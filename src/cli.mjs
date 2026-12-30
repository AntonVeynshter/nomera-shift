import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { fail, requireValue, ShiftError } from './errors.mjs';
import { isResourceId } from './platform-primitives.mjs';
import { discoverProject, taskStoreOptions } from './profile-composition.mjs';
import { initializeProjectState } from './project-initialization.mjs';
import { createDeploymentCriterion, inspectTaskReviewEvidence, validateTaskVerification } from './verification.mjs';
import { verifyTaskForCaller, taskVerificationFacts } from './task-verification.mjs';
import { assertManualCriterion } from './manual-review-policy.mjs';
import { inspectRun, inspectedResultValidator } from './runner.mjs';
import { MAX_OUTPUT_BYTES, detailWriter, formatBounded, readDetailPage, shortenUtf8 } from './format.mjs';
import { compactTaskList, projectTaskList } from './task-list.mjs';
import { normalizeInventoryFilter } from './inventory.mjs';
import { listOutbox, sendOutbox, showOutbox } from './outbox.mjs';
import { VERSION } from './version.mjs';
import { runGameCLI } from './game-cli.mjs';
import { runUsageCLI } from './usage-cli.mjs';
import { runAgentCensusCLI } from './agent-census-cli.mjs';
import { isDeepStrictEqual } from 'node:util';
import { buildLaunchOwnerIntent, launchTask } from './launch.mjs';
import { runIdFor } from './lifecycle-internal.mjs';
import { readSourcePage } from './source-read.mjs';
import { listSourcePage } from './source-list.mjs';
import { findSourcePage } from './source-find.mjs';
import { findSourcePathsPage } from './source-paths.mjs';
import { inspectProject } from './doctor.mjs';
import { listDeployments, showDeployment, verifyDeployment } from './deployment.mjs';
import { checkProjectCommand } from './command-preflight.mjs';
import { summarizeRoles, recommendRoleTask, isRoleId, roleJoinClaimInput, durableRoleSnapshot, assignmentConfirmationTimes } from './roles.mjs';
import { createExecutionContext, requireExecutionBudget, remainingExecutionMs, isExecutionControlError } from './execution-context.mjs';
import { joinRole, readTaskReplay, matchTaskReplay, requireReplayOperands, replayResumeTask, replayWaitTask } from './role-join.mjs';
import { ROLE_POLICY_CLI_OPTIONS, isRolePolicyAction, normalizeRolePolicyCLI, rolePolicyFailure, runRolePolicyCaller } from './role-policy-cli.mjs';
import { taskReceiptFacts, formatTaskReceipt, projectCommittedRequest, projectMatchedTaskCommit, committedTaskFacts, compactTaskFailure } from './task-receipt.mjs';
import { TASK_OPERATION_REGISTRY, normalizeTaskOperationCLI, normalizeTaskOwnerContextCLI, dispatchTaskOperation, authorizeTaskOperation, inspectFinalRelease, isDefiniteTaskRefusal, storedTextRefusal } from './task-operations.mjs';
import { normalizeRequestPageCLI, readRequestReceiptPage, requestPageFailure } from './request-receipt-page.mjs';
import { missingRenewalFences } from './workers/assignment-view.mjs';
import { pickupLine } from './workers/pickup.mjs';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CLI_INPUT_BUFFER_BYTES = 65536;
const BOOLEAN_FLAGS = new Set(['compact', 'all', 'me', 'stalls', 'takeovers', 'missing-id', 'unassigned', 'question', 'release', 'prepare', 'requires-author-acceptance', 'source-only', 'intent-only', 'help', 'version']);
const GLOBAL_FLAGS = new Set(['project', 'agent-id', 'agent', 'request-id', 'revision', 'assignment', 'generation', 'help', 'version']);
const TASK_AUTHOR_ACTIONS = new Set(['edit', 'close-as-not-relevant', 'takeover', 'reopen']);
const TASK_AUTHOR_NEUTRAL_FIELDS = new Set(['title', 'source', 'priority', 'next']);
const OPTIONS = {
  ...Object.fromEntries([...TASK_AUTHOR_ACTIONS].map(action => ['task ' + action, [
    ...Object.keys(TASK_OPERATION_REGISTRY[action].cli.optionFields),
    ...TASK_OPERATION_REGISTRY[action].cli.booleanFlags,
  ]])),
  ...ROLE_POLICY_CLI_OPTIONS,
  blockers: ['task', 'role', 'me', 'page', 'stalls'],
  changes: ['task', 'role', 'me', 'after', 'page'],
  brief: ['task', 'role', 'me', 'takeovers', 'offset', 'snapshot'],
  doctor: [],
  init: ['id', 'artifact-root', 'runner', 'source-only', 'team'],
  'task create': ['title', 'acceptance', 'artifact', 'sha256', 'deployment', 'review-subject', 'review-sha256', 'review-revision', 'review-authors', 'requires-author-acceptance', 'role', 'resource', 'source', 'priority', 'next', 'depends-on', 'id'],
  'task comment': ['text', 'question'],
  'task next': ['role', 'resource', 'skip'],
  'task list': ['compact', 'all', 'offset', 'limit', 'snapshot-id', 'literal', 'run-id', 'state', 'role', 'resource'],
  'task show': [], 'task claim': ['prepare'], 'task resume': [], 'task verify': [],
  'task transfer': ['to-agent-id', 'to-agent', 'to-role', 'reason'],
  'task renew': ['progress', 'evidence', 'next', 'renewal-number'],
  'task bind-resource': ['resource'],
  'task reassign': ['to-agent-id', 'to-agent', 'to-role', 'reason'],
  'task release': ['reason', 'next', 'evidence', 'generation'],
  'role list': ['offset', 'limit', 'snapshot'], 'role show': [],
  'role next': ['role', 'wait-ms'], 'role join': ['owner-proof', 'policy-revision'],
  'task wait': ['run', 'receipt', 'next', 'release'],
  'task start': ['command', 'attempt', 'owner-proof', 'policy-revision', 'intent-only'],
  'task finish': ['evidence'],
  'task review': ['decision', 'artifact', 'reason'],
  'task question-read': [],
  'task question-resolve': ['text'],
  'task author-accept': ['decision', 'evidence'],
  'request show': ['offset', 'snapshot'], history: ['task', 'after-seq', 'limit'], 'details show': ['offset'],
  'outbox send': ['title', 'text', 'request-id'], 'outbox list': ['after', 'limit'],
  'outbox show': ['offset', 'sha256', 'snapshot'],
  'source read': ['line', 'offset', 'snapshot', 'sha256'],
  'source list': ['offset', 'snapshot', 'limit', 'count-before', 'count-extensions'],
  'source find': ['literal', 'offset', 'snapshot', 'sha256', 'limit'],
  'source paths': ['literal', 'offset', 'snapshot', 'limit'],
  'deployment list': [], 'deployment show': [], 'deployment verify': [], 'deployment compare': [],
  'command check': ['resource'],
};
for (const action of Object.keys(TASK_OPERATION_REGISTRY)) {
  OPTIONS['task ' + action] = [...new Set([...OPTIONS['task ' + action], 'owner-proof', 'policy-revision'])];
}
const MUTATIONS = new Set([...TASK_AUTHOR_ACTIONS, 'create', 'comment', 'claim', 'transfer', 'renew', 'bind-resource', 'reassign', 'release', 'wait', 'resume', 'finish', 'review', 'question-read', 'question-resolve', 'author-accept', 'start']);
const HOLDER_MUTATIONS = new Set(['transfer', 'renew', 'bind-resource', 'wait', 'resume', 'finish', 'start']);

export function parseArgs(args) {
  requireValue(Array.isArray(args) && args.every(token => typeof token === 'string'),
    'ARGUMENT_INVALID', 'Arguments must be an array of strings.');
  // Bound decoded UTF-8 tokens plus one separator per argument without joining them.
  let argumentBytes = 0;
  for (const token of args) {
    argumentBytes += Buffer.byteLength(token, 'utf8') + 1;
    requireValue(argumentBytes <= CLI_INPUT_BUFFER_BYTES, 'ARGUMENT_TOO_LARGE',
      'CLI arguments exceed the 65536-byte UTF-8 buffer limit.');
  }
  const flags = {};
  const positional = [];
  let literal = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === '--' && !literal) { literal = true; continue; }
    if (literal || !token.startsWith('--')) { positional.push(token); continue; }
    const equals = token.indexOf('=');
    const key = token.slice(2, equals < 0 ? undefined : equals);
    requireValue(key && !Object.hasOwn(flags, key), 'ARGUMENT_INVALID', 'Options must have a name and may appear only once.');
    if (BOOLEAN_FLAGS.has(key)) {
      requireValue(equals < 0, 'ARGUMENT_INVALID', 'Boolean options do not accept a value.');
      flags[key] = true;
    } else {
      const value = equals < 0 ? args[++index] : token.slice(equals + 1);
      requireValue(typeof value === 'string' && (equals >= 0 || !value.startsWith('--')), 'ARGUMENT_MISSING', 'Option --' + key + ' requires a value.');
      // Keep every name visible to duplicate and command-option validation.
      Object.defineProperty(flags, key, { value, enumerable: true, writable: true, configurable: true });
    }
  }
  return { flags, positional };
}

function required(flags, name) {
  requireValue(typeof flags[name] === 'string' && flags[name].length > 0, 'ARGUMENT_MISSING', 'Option --' + name + ' is required.');
  return flags[name];
}

function taskCreateOptions(positional, flags) {
  requireValue(positional.length === 2, 'ARGUMENT_INVALID', 'task create does not accept an existing task ID.');
  const title = required(flags, 'title');
  const description = required(flags, 'acceptance');
  const reviewOptions = ['review-subject', 'review-sha256', 'review-revision', 'review-authors'];
  const independent = reviewOptions.some(key => flags[key] !== undefined);
  const hasArtifact = flags.artifact !== undefined || flags.sha256 !== undefined;
  if (independent) {
    for (const key of reviewOptions) required(flags, key);
    requireValue(!hasArtifact && flags.deployment === undefined,
      'INVALID_INDEPENDENT_REVIEW', 'Independent manual review cannot be combined with artifact or deployment criteria.');
  }
  if (flags.deployment !== undefined) required(flags, 'deployment');
  if (hasArtifact) {
    requireValue(flags.artifact?.length > 0 && flags.sha256?.length > 0,
      'ARTIFACT_CRITERION_INVALID', 'Use --artifact and --sha256 together.');
    requireValue(!flags.deployment, 'DEPLOYMENT_CRITERION_INVALID', 'Use --deployment or --artifact with --sha256, not both.');
    requireValue(/^[0-9a-f]{64}$/i.test(flags.sha256), 'ARTIFACT_CRITERION_INVALID',
      '--sha256 must be a 64-digit SHA-256 from the agreed criterion.');
  }
  const manualCriterion = !flags.deployment && !hasArtifact
    ? assertManualCriterion({ type: 'manual', description, ...(independent ? {
      independentReview: {
        authors: flags['review-authors'].split(','),
        subject: { ref: flags['review-subject'], sha256: flags['review-sha256'].toLowerCase(),
          revision: flags['review-revision'] },
      },
    } : {}) }) : undefined;
  return { title, description, hasArtifact, manualCriterion };
}

function integer(value, name, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  requireValue(typeof value === 'string' && /^\d+$/.test(value), 'ARGUMENT_INVALID', '--' + name + ' must be an integer.');
  const result = Number(value);
  requireValue(Number.isSafeInteger(result) && result >= min && result <= max, 'ARGUMENT_INVALID', '--' + name + ' is outside its supported range.');
  return result;
}

function createRoleWait(waitMs, { now = () => performance.now(), sleep: pause = sleep } = {}, ownedBudget = false) {
  let previous;
  const clock = () => {
    const current = now();
    requireValue(Number.isFinite(current) && (previous === undefined || current >= previous),
      'ROLE_WAIT_CLOCK_INVALID', 'The local role-wait clock did not progress safely.');
    previous = current;
    return current;
  };
  const started = clock();
  const limit = Math.ceil(waitMs / 1000) + 1;
  let observations = 1;
  const remaining = () => waitMs - (clock() - started);
  const withinCap = () => requireValue(observations < limit,
    'ROLE_WAIT_CLOCK_INVALID', 'The local role-wait clock did not progress safely.');
  return {
    async pause(operationContext) {
      const left = remaining();
      if (left <= 0) return false;
      withinCap();
      const budget = operationContext === undefined ? 1000
        : ownedBudget ? remainingExecutionMs(operationContext) : requireExecutionBudget(operationContext);
      if (budget === 0) return false;
      await pause(Math.min(1000, left, budget));
      if (remaining() <= 0) return false;
      if (operationContext !== undefined) {
        // Our wait budget ends polling; an earlier supplied caller deadline remains an error.
        const leftInBudget = ownedBudget ? remainingExecutionMs(operationContext) : requireExecutionBudget(operationContext);
        if (leftInBudget === 0) return false;
      }
      return true;
    },
    beginObservation() {
      if (remaining() <= 0) return false;
      withinCap();
      observations += 1;
      return true;
    },
  };
}

function identifier(value, name) {
  requireValue(typeof value === 'string' && ID.test(value), 'ARGUMENT_INVALID', name + ' must be a short stable ID.');
  return value;
}

function taskRecoveryFits(input, observation = {}, { reserveShortResult = true } = {}) {
  // Serialization reserves only; these coordinates are never returned as facts.
  const coordinate = Number.MAX_SAFE_INTEGER;
  const known = { ok: false, requestId: input.requestId, committed: true,
    taskId: input.taskId, revision: coordinate, eventSeq: coordinate,
    replayed: false, cleanupFailed: true,
    ...(reserveShortResult ? { resultOmitted: true } : {}), ...observation,
    error: { code: 'RESULT_COMMITTED_OUTPUT_FAILED', causeCode: 'A'.repeat(80) } };
  const unknown = { ok: false, requestId: input.requestId, taskId: input.taskId,
    dispatched: false, effect: 'unknown', cleanupFailed: true, ...observation,
    error: { code: 'A'.repeat(80) } };
  return [known, unknown].every(value =>
    Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8') <= MAX_OUTPUT_BYTES);
}

function taskAuthorControlRefusal(input) {
  // No mutation or verification was dispatched. An older request
  // with this key may exist, so this refusal does not assert committed:false.
  const value = { ok: false, kind: 'task-operation-control-refusal',
    requestId: input.requestId, taskId: input.taskId,
    dispatched: false, effect: 'absent',
    error: { code: 'OUTPUT_ID_BUDGET_EXCEEDED',
      message: 'The complete task/request identities cannot fit the required application recovery reply.' } };
  const output = JSON.stringify(value) + '\n';
  requireValue(Buffer.byteLength(output, 'utf8') <= 65536,
    'CONTROL_OUTPUT_TOO_LARGE', 'The complete control refusal exceeds its output budget.');
  return { output, exitCode: 1 };
}

function taskAuthorFailure(error, { input, outcome, dispatched = false,
  closeFailed = false, closeOnly = false, profile, actor, StoreError, operationContext } = {}) {
  const reported = userError(error);
  const journal = !outcome && dispatched && profile && input ? projectCommittedRequest(error, {
    requestId: input.requestId, targetKind: 'task', targetId: input.taskId,
    projectId: profile.projectId, actorId: actor?.sessionUuid, operation: input.operation }, StoreError) : null;
  const code = typeof reported.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(reported.code)
    ? reported.code : 'INTERNAL_ERROR';
  const value = { ok: false,
    ...(outcome ? {
      ...taskReceiptFacts(outcome.result), committed: true, replayed: outcome.replayed,
    } : journal ? committedTaskFacts(journal) : {
      ...(input ? { requestId: input.requestId, taskId: input.taskId } : {}),
      dispatched, effect: !dispatched || isDefiniteTaskRefusal(error) ? 'absent' : 'unknown',
    }),
    ...(closeFailed && !closeOnly ? { cleanupFailed: true } : {}),
    error: outcome ? closeOnly ? { code: 'STORE_CLOSE_FAILED' }
      : { code: 'RESULT_COMMITTED_OUTPUT_FAILED', causeCode: code }
      : journal ? { code: 'ALREADY_COMMITTED', details: journal }
        : code === 'TASK_OPERATION_INPUT_INVALID' ? reported : { code },
  };
  // All required post-dispatch fields were reserved using these same identities.
  // Optional diagnostics never displace or truncate the actual receipt facts.
  let output = JSON.stringify(value) + '\n';
  if (Buffer.byteLength(output, 'utf8') > MAX_OUTPUT_BYTES &&
      (journal || outcome && Object.hasOwn(outcome.result, 'target'))) {
    output = JSON.stringify(compactTaskFailure(value, { receipt: outcome?.result, committed: journal })) + '\n';
  }
  requireValue(Buffer.byteLength(output, 'utf8') <= MAX_OUTPUT_BYTES,
    'OUTPUT_ID_BUDGET_EXCEEDED', 'The admitted task recovery reply exceeded its reserved budget.');
  return { output, exitCode: 1 };
}

async function runTaskAuthorOperation(profile, input, actor, {
  operationContext, openStore, storeOptions,
}) {
  let connection, outcome, failure, response, StoreError;
  let dispatched = false, closeFailed = false, closeOnly = false;
  try {
    requireExecutionBudget(operationContext);
    connection = await openStore({ ...storeOptions, initialize: false, operationContext });
    ({ StoreError } = await import('./store.mjs'));
    requireExecutionBudget(operationContext);
    dispatched = true;
    const received = dispatchTaskOperation(connection, input, actor, { includeOutcome: true });
    const result = received?.result;
    requireValue(taskReceiptFacts(result, { requestId: input.requestId, taskId: input.taskId,
      operation: input.operation, projectId: profile.projectId, actorId: actor.sessionUuid }) &&
      typeof received.replayed === 'boolean',
    'TASK_OPERATION_RESULT_INVALID', 'The task service did not return its complete request result.');
    outcome = received;
    requireExecutionBudget(operationContext);
    const output = formatTaskReceipt({ ok: true, ...result, replayed: received.replayed, directives: received.directives }, {
      receipt: result, actorId: actor.sessionUuid, writeDetail: detailWriter(profile, { operationContext }),
    });
    requireValue(Buffer.byteLength(output, 'utf8') <= MAX_OUTPUT_BYTES,
      'OUTPUT_ID_BUDGET_EXCEEDED', 'The task application reply exceeds its output budget.');
    response = { output: pickupLine(profile, actor, result, output), exitCode: 0 };
  } catch (error) { failure = error; }
  finally {
    try { connection?.close(); }
    catch (error) {
      closeFailed = true;
      if (!failure) { failure = error; closeOnly = true; }
    }
  }
  return failure ? taskAuthorFailure(failure, {
    input, outcome, dispatched, closeFailed, closeOnly, profile, actor, StoreError, operationContext,
  }) : response;
}

function observedOperationFacts(reservation, observation, observationOnly) {
  const facts = {};
  for (const field of ['runId', 'receiptRef']) {
    if (reservation?.[field] !== undefined) facts[field] = reservation[field];
  }
  for (const [field, target] of [['runId', 'runId'], ['state', 'runState'],
    ['runnerState', 'runnerState'], ['receiptRef', 'receiptRef'],
    ['observationRef', 'observationRef'], ['observedAt', 'observedAt']]) {
    if (observation?.[field] !== undefined) facts[target] = observation[field];
  }
  if (observationOnly !== undefined) facts.observationOnly = observationOnly;
  return facts;
}

function taskIdentifier(value, name) {
  requireValue(typeof value === 'string' && value.trim().length > 0 && value.length <= 200,
    'ARGUMENT_INVALID', name + ' must be nonblank and contain at most 200 UTF-16 code units.');
  return value;
}

function identity(flags, env) {
  const sessionUuid = flags['agent-id'] || env.NOMERA_SHIFT_SESSION_ID;
  requireValue(typeof sessionUuid === 'string' && UUID.test(sessionUuid), 'AGENT_ID_REQUIRED', 'Provide your session UUID with --agent-id or NOMERA_SHIFT_SESSION_ID.');
  const name = flags.agent || env.NOMERA_SHIFT_AGENT || 'session-' + sessionUuid.slice(0, 8);
  requireValue(typeof name === 'string' && name.trim() && name.length <= 200, 'AGENT_NAME_INVALID', 'The agent name must contain 1–200 characters.');
  return { sessionUuid: sessionUuid.toLowerCase(), name };
}

function explicitTaskFences(flags) {
  const explicitRevision = flags.revision === undefined ? undefined : integer(flags.revision, 'revision', { min: 1 });
  const explicitAssignment = flags.assignment === undefined ? undefined : taskIdentifier(flags.assignment, 'assignment');
  const explicitGeneration = flags.generation === undefined ? undefined : integer(flags.generation, 'generation');
  return { explicitRevision, explicitAssignment, explicitGeneration };
}

function assignedTaskInput(action, positional, flags) {
  requireValue(positional.length === 3, 'ARGUMENT_INVALID', 'The command requires the task ID.');
  const id = taskIdentifier(positional[2], 'task ID');
  const fences = explicitTaskFences(flags);
  const text = (option, field = option) => {
    const value = required(flags, option);
    requireValue(value.trim().length > 0 && value.length <= 10000, 'INVALID_INPUT',
      field + ' must be a nonempty string of at most 10000 characters.', { field });
    return value;
  };
  if (action === 'finish') return { id, fences, input: { verification: { ref: text('evidence') } } };
  if (action === 'review') {
    const decision = required(flags, 'decision');
    requireValue(decision === 'accepted' || decision === 'rejected', 'INVALID_INPUT',
      'decision must be accepted or rejected.');
    return { id, fences, input: { decision, artifactRef: text('artifact', 'artifactRef'),
      rationale: text('reason', 'rationale') } };
  }
  if (action === 'bind-resource') {
    const resource = required(flags, 'resource');
    requireValue(ID.test(resource), 'INVALID_INPUT', 'resource must be one portable operation ID of 1–128 characters.');
    return { id, fences, input: { resource } };
  }
  const sessionUuid = flags['to-agent-id'], name = flags['to-agent'];
  requireValue(typeof sessionUuid === 'string' && UUID.test(sessionUuid),
    'TASK_OPERATION_INPUT_INVALID',
    'input.to.sessionUuid: --to-agent-id is required and must contain a valid recipient session UUID.',
    { operation: action, field: 'input.to.sessionUuid', retrySafe: false, effect: 'absent' });
  requireValue(typeof name === 'string' && name.trim().length > 0 && name.length <= 200,
    'TASK_OPERATION_INPUT_INVALID',
    'input.to.name: --to-agent is required and must contain 1-200 nonblank UTF-16 code units.',
    { operation: action, field: 'input.to.name', retrySafe: false, effect: 'absent' });
  const target = { sessionUuid: sessionUuid.toLowerCase(), name };
  if (Object.hasOwn(flags, 'to-role')) {
    const role = flags['to-role'];
    requireValue(typeof role === 'string' && role.trim().length > 0 && role.length <= 200,
      'TASK_OPERATION_INPUT_INVALID',
      'input.to.role: --to-role must contain 1-200 nonblank UTF-16 code units when supplied.',
      { operation: action, field: 'input.to.role', retrySafe: false, effect: 'absent' });
    target.role = role;
  }
  return { id, fences, input: { to: target, reason: text('reason') } };
}

function contextFor(store, action, id, flags, actor, requestId, task, fences, { projectId, priorDispatch, ownerContext = {} } = {}) {
  // Validate explicit fences before any convenience read.
  const { explicitRevision, explicitAssignment, explicitGeneration, explicitRenewalNumber } = fences ?? explicitTaskFences(flags);
  const replay = readTaskReplay(store, requestId, projectId);
  const previous = replay?.legacy ?? null;
  const needsFence = ['claim', 'takeover', 'reassign', 'review', 'author-accept'].includes(action) || HOLDER_MUTATIONS.has(action);
  if (!replay && action === 'renew' && priorDispatch !== 'none' &&
      (explicitRevision === undefined || explicitAssignment === undefined || explicitGeneration === undefined)) {
    fail(...missingRenewalFences(requestId, flags));
  }
  let observed = replay ? null : typeof task === 'function' ? task() : task;
  if (!replay && id !== null && needsFence && !observed &&
      (flags.assignment === undefined || flags.generation === undefined)) observed = store.getTask(id);
  const original = previous?.request ?? replay?.context;
  const expectedRevision = explicitRevision !== undefined
    ? explicitRevision : original ? original.expectedRevision : observed?.revision;
  const context = { requestId, actor, ...ownerContext };
  if (explicitRenewalNumber !== undefined) context.expectedRenewalNumber = explicitRenewalNumber;
  if (expectedRevision !== undefined && expectedRevision !== null) context.expectedRevision = expectedRevision;
  if (explicitAssignment !== undefined) context.assignmentId = explicitAssignment;
  else if (original && Object.hasOwn(original, 'assignmentId')) context.assignmentId = original.assignmentId;
  else if (!replay && ['claim', 'takeover', 'reassign', 'review', 'author-accept'].includes(action) && observed) {
    context.assignmentId = observed.assignment?.id ?? null;
  } else if (!replay && HOLDER_MUTATIONS.has(action) &&
      typeof observed?.assignment?.holder?.sessionUuid === 'string' &&
      observed.assignment.holder.sessionUuid.toLowerCase() === actor.sessionUuid) {
    context.assignmentId = observed.assignment.id;
  }
  if (explicitGeneration !== undefined) context.assignmentGeneration = explicitGeneration;
  else if (original && Object.hasOwn(original, 'assignmentGeneration')) context.assignmentGeneration = original.assignmentGeneration;
  else if (!replay && needsFence && observed && Object.hasOwn(observed, 'assignmentGeneration')) {
    context.assignmentGeneration = observed.assignmentGeneration;
  }
  if (replay && !previous && needsFence && !['claim', 'start', 'resume', 'wait'].includes(action) &&
      (context.expectedRevision === undefined || context.assignmentId === undefined ||
        (context.assignmentGeneration === undefined && !(action === 'review' && replay.generationOmitted)))) {
    requireReplayOperands(replay, 'task fences');
  }
  // Launch needs today's run for observation, never as the source of old fences.
  if (action === 'start' && !observed) observed = store.getTask(id);
  return { context, previous, replay: previous ? null : replay, task: observed };
}

function optionalValues(flags, map) {
  const result = {};
  for (const [option, field] of Object.entries(map)) if (flags[option] !== undefined) result[field] = flags[option];
  return result;
}

async function defaultOpenStore(options) {
  let module;
  try { module = await import('./store.mjs'); }
  catch (error) {
    if (error.code === 'ERR_MODULE_NOT_FOUND') fail('STORE_NOT_AVAILABLE', 'The integrator has not supplied src/store.mjs to this source proposal.');
    throw error;
  }
  return module.openStore(options);
}

async function defaultReadRoleContext(options, roleIds, filters) {
  const module = await import('./store.mjs');
  return module.readRoleContext(options, roleIds, filters);
}

async function defaultReadTaskInventory(options, page, { all = false } = {}) {
  const module = await import('./store.mjs');
  return module.readTaskInventory(options, page, { metadataOnly: true, all });
}

function userError(error) {
  if ((error?.name === 'ShiftError' || error?.name === 'StoreError') && typeof error.code === 'string') {
    return { code: error.code, message: error.message, ...(error.details === undefined ? {} : { details: error.details }) };
  }
  if (['ENOENT', 'EACCES', 'EPERM', 'EEXIST', 'ENOTDIR', 'EISDIR'].includes(error?.code)) {
    return { code: 'LOCAL_IO_' + error.code, message: 'A required local path could not be accessed. Check the selected project, configured roots and file permissions.' };
  }
  return { code: 'INTERNAL_ERROR', message: 'The operation failed unexpectedly; no raw stack or external driver error was printed.' };
}

function roleNextPresentationFailure(value, error) {
  // This partial observation is encoded without another detail publication.
  const hasTask = value.task !== null;
  const failure = { ok: false, requestId: null, requestRecorded: false,
    kind: 'role-next',
    ...(hasTask ? { asOf: value.asOf,
      task: { id: value.task.id, revision: value.task.revision, role: value.task.role,
        selectionReason: { action: value.task.selectionReason.action } } }
      : { task: null, configured: value.configured, observedAt: value.observedAt }),
    error: { ...(value.error ?? userError(error)) },
    ...(value.cleanupFailed === true ? { cleanupFailed: true } : {}),
    shortened: true, detailUnavailable: true,
    next: hasTask ? 'Use task show with the observed task ID. This recommendation has not claimed it.'
      : 'Use role list to inspect coverage. Unknown sources do not imply vacancy.' };
  const encode = () => JSON.stringify(failure) + '\n';
  let output = encode();
  if (Buffer.byteLength(output, 'utf8') > MAX_OUTPUT_BYTES) {
    failure.error = { code: failure.error.code, message: shortenUtf8(failure.error.message, 128) };
    output = encode();
  }
  if (Buffer.byteLength(output, 'utf8') > MAX_OUTPUT_BYTES) {
    delete failure.error.message;
    output = encode();
  }
  if (hasTask && Buffer.byteLength(output, 'utf8') > MAX_OUTPUT_BYTES) {
    // Two maximally escaped 200-unit IDs cannot always fit together. Preserve
    // the whole task lookup identity; omitted role metadata is not unknown.
    delete failure.task.role;
    failure.next = 'Role omitted to fit the response budget. Use task show with the observed task ID.';
    output = encode();
  }
  requireValue(Buffer.byteLength(output, 'utf8') <= MAX_OUTPUT_BYTES,
    'OUTPUT_ID_BUDGET_EXCEEDED', 'The completed role observation exceeds its recovery frame.');
  return { output, exitCode: 1 };
}

function roleCoveragePage(rows, { observedAt, policyRevision, snapshot, offset = 0, limit = 10, writeDetail, cleanupError, kind = 'role-list' } = {}) {
  const total = rows.length;
  const start = Math.min(offset, total);
  const view = (page, detail) => ({
    ok: cleanupError === undefined, kind, configured: true, observedAt, policyRevision, source: 'shift_assignments',
    ...(cleanupError === undefined ? {} : { cleanupFailed: true, error: cleanupError }),
    ...(snapshot === undefined ? {} : { snapshot, snapshotScope: 'durable', atomic: false }),
    total, offset: start, shown: page.length, omitted: total - page.length,
    omittedBefore: start, omittedAfter: total - start - page.length,
    nextOffset: start + page.length < total ? start + page.length : null,
    roles: page, ...(detail ? { detail, fieldsOmitted: true } : {}),
    note: 'Assignment coverage is not proof of process ownership or observed agent activity.',
  });
  const fits = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8') <= 1900;
  const full = view(rows.slice(start, start + limit));
  if (fits(full)) return full;
  // The details:<UUID> reference has fixed ASCII width. Size the prefix before
  // publishing anything so the retained page and its wire cursor cannot diverge.
  const referenceWidth = 'details:00000000-0000-0000-0000-000000000000';
  const compact = [];
  for (const row of full.roles) {
    compact.push({
      id: row.id, configured: row.configured, criticality: row.criticality,
      status: row.status, scope: row.scope, availableSlots: row.availableSlots,
      ...(row.leaseMs === undefined ? {} : { leaseMs: row.leaseMs }),
      ...(row.confirmationIntervalMs === undefined ? {} : { confirmationIntervalMs: row.confirmationIntervalMs }),
      detailRef: referenceWidth, jsonPointer: '/roles/' + compact.length,
    });
    if (compact.length > 1 && !fits(view(compact, referenceWidth))) {
      compact.pop();
      break;
    }
  }
  if (cleanupError) {
    // One complete escaped ID can exceed the reserve. Bound the final frame
    // before its sole publication; the diagnostic code remains lossless.
    const fitsWire = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8') <= MAX_OUTPUT_BYTES;
    if (!fitsWire(view(compact, referenceWidth))) cleanupError = { code: cleanupError.code };
    requireValue(fitsWire(view(compact, referenceWidth)), 'OUTPUT_ID_BUDGET_EXCEEDED',
      'The complete role identifiers exceed the output budget.');
  }
  const detail = writeDetail(view(full.roles.slice(0, compact.length)));
  for (const row of compact) row.detailRef = detail;
  return view(compact, detail);
}

function taskListOutput(inventory, cleanupFailed, compact) {
  const present = value => cleanupFailed ? ({
    ...value, ok: false, cleanupFailed: true,
    error: { code: 'STORE_CLOSE_FAILED', message: 'The task inventory was read, but the local store could not close cleanly.' },
  }) : value;
  if (compact) return taskListLines(inventory, present);
  const fits = value => Buffer.byteLength(JSON.stringify(present(value)) + '\n', 'utf8') <= MAX_OUTPUT_BYTES;
  return JSON.stringify(present(projectTaskList(inventory, fits))) + '\n';
}

function help() {
  return {
    ok: true, version: VERSION, status: 'RELEASE_CANDIDATE',
    usage: ['nomera-shift doctor', 'nomera-shift init [--id ID] [--source-only|--team standard]',
      'nomera-shift source read PATH [--line N | --offset N --snapshot H] [--sha256 H]',
      'nomera-shift source list DIR [--count-before UTC [--count-extensions EXTS]] | find PATH --literal TEXT | paths DIR --literal TEXT',
      'nomera-shift source find PATH | source paths DIR --literal TEXT --project PATH',
      'nomera-shift changes|blockers|brief --help',
      'nomera-shift task create --help',
      'nomera-shift task comment ID --text TEXT [--question]', 'nomera-shift task list --help',
      'nomera-shift task next | show ID | claim ID | release ID | edit ID | close-as-not-relevant ID | takeover ID | reopen ID',
      'nomera-shift task transfer | reassign ID --help',
      'nomera-shift task renew ID --renewal-number N --progress TEXT --evidence REF [--next TEXT] | bind-resource ID --resource ID',
      'nomera-shift role list | show ROLE | next [--role ROLE] [--wait-ms N] | join',
      'nomera-shift task start ID --command REF --attempt ID [--intent-only --request-id ID --revision N --assignment ID --generation N --policy-revision null|N] | wait ID --run RUN_ID --next TEXT [--receipt REF] [--release]',
      'nomera-shift task resume ID | verify ID | finish ID --evidence REF',
      'nomera-shift task review ID --help',
      'nomera-shift task question-read ID QUESTION_ID | question-resolve ID QUESTION_ID --text TEXT',
      'nomera-shift request show --help', 'nomera-shift history [--task ID]', 'nomera-shift details show details:UUID',
      'nomera-shift outbox send --title TEXT --text TEXT --request-id ID | list [--after MESSAGE_ID] | show MESSAGE_ID',
      'nomera-shift deployment list | show ID | verify ID | compare ID',
      'nomera-shift command check REF', 'nomera-shift game --help', 'nomera-shift usage --help', 'nomera-shift agents --help', 'nomera-shift open|connect|look|resource|files|session|cleanup|directive|handoff|knowledge|ai --help', 'nomera-shift demo'],
    globals: '--project PATH --agent-id UUID --agent NAME --request-id ID --revision N --assignment ID',
  };
}

// Serialize only after the snapshot is complete and its close outcome is known.
function taskListLines(inventory, present) {
  const { tasks, ...header } = compactTaskList(inventory);
  const line = value => {
    const encoded = JSON.stringify(value) + '\n';
    requireValue(Buffer.byteLength(encoded, 'utf8') <= MAX_OUTPUT_BYTES,
      'OUTPUT_ID_BUDGET_EXCEEDED', 'A complete inventory record exceeds the output budget.');
    return encoded;
  };
  return line(present(header)) + tasks.map(line).join('');
}

export async function runCLI(args, { cwd = process.cwd(), env = process.env, openStore = defaultOpenStore, readRoleContext = defaultReadRoleContext, readTaskInventory = defaultReadTaskInventory, inspect = inspectRun, launch = launchTask, launchIntent = buildLaunchOwnerIntent, roleWait, operationContext } = {}) {
  let profile;
  let store;
  let StoreError;
  let actor;
  let deliveryRead = false;
  let requestId = null;
  let trustedInspection = null;
  let trustedLaunch = null;
  let committedResult = null;
  let committedMutationFacts = null;
  let committedEvidence = null;
  let mutationErrorBinding;
  let mutationDispatched = false;
  let mutationIntentCompared = false;
  const dispatchMutation = work => { mutationDispatched = true; return work(); };
  let historicalReceipt = null;
  let historicalLookupFailure = null;
  let historicalDetail;
  let completedVerification = null;
  let verificationDispatched = false;
  let verificationTaskId;
  let committedReplayed;
  let recoveryInspection = null;
  let observationOnly;
  let primaryFailed = false;
  let initialization = null;
  let outboxCommand = false;
  let sourceCommand = false;
  let doctorCommand = false;
  let preflightCommand = false;
  let taskListCommand = false;
  let taskAuthorCommand = false;
  let taskVerificationCommand = false;
  let taskStartCommand = false;
  let taskStartIntentCommand = false;
  let taskAuthorInput;
  let requestPageCommand = false;
  let requestPageInput;
  let taskLifecycleCommand = false;
  let pendingLifecycleFailure;
  let detailOperationContext;
  const retainObserved = (known, { observationOnly: only } = {}) => {
    recoveryInspection = known;
    if (only !== undefined) observationOnly = only;
  };
  const retainedObservationOptions = () => ({
    operationContext: detailOperationContext, retainObservation: true,
    onRecovery: retainObserved,
    onPublication: (publication, known, metadata) => retainObserved(known, metadata),
  });
  const hasRetainedObservation = () => taskLifecycleCommand &&
    typeof recoveryInspection?.observationRef === 'string' &&
    recoveryInspection.observationRef.startsWith('details:') &&
    UUID.test(recoveryInspection.observationRef.slice(8));
  const lifecyclePresentation = (value) => {
    const known = recoveryInspection;
    if (!hasRetainedObservation() ||
        typeof known.receiptRef !== 'string' || value.receiptRef !== known.receiptRef ||
        Buffer.byteLength(JSON.stringify(known.receiptRef), 'utf8') <= 256) return value;
    // This is an address of the complete captured receipt, never a shortened URI.
    // Native request/inspection operands and the whole-result detail remain raw.
    return { ...value, receiptRef: { detailRef: known.observationRef, jsonPointer: '/receiptRef' } };
  };
  const lifecyclePublicationFailureDetails = (error) => {
    if (!taskLifecycleCommand || !error.details || typeof error.details !== 'object') return undefined;
    const details = Object.fromEntries(['effect', 'published', 'publicationAttempted']
      .filter(key => Object.hasOwn(error.details, key))
      .map(key => [key, error.details[key]]));
    return Object.keys(details).length ? details : undefined;
  };
  const nativeHistoricalReceipt = () =>
    ['task', 'role_policy'].includes(historicalReceipt?.result?.target?.kind);
  const historicalOutput = (value, exitCode, { publish = false } = {}) => {
    // These are the actual original receipt coordinates, not a current task.
    const original = historicalReceipt.result;
    const facts = { projectId: original.projectId, requestId: original.requestId,
      actorId: original.actorId, target: original.target, revision: original.revision,
      eventSeq: original.eventSeq, committed: true };
    const encode = object => JSON.stringify(object) + '\n';
    const fits = object => Buffer.byteLength(encode(object), 'utf8') <= MAX_OUTPUT_BYTES;
    // Preserve ordinary request-show's one complete private detail. A failed
    // publication is never retried by the known-result error/close path.
    if (publish && historicalDetail === undefined)
      historicalDetail = detailWriter(profile, { operationContext: detailOperationContext })(value);
    const complete = { ...value, ...facts,
      ...(historicalDetail === undefined ? {} : { detail: historicalDetail }) };
    if (fits(complete)) return { output: encode(complete), exitCode };
    if (historicalDetail !== undefined) {
      const compact = { ok: value.ok !== false, kind: 'committed-request',
        asOf: historicalReceipt.at, ...facts, operation: original.operation,
        result: { detailRef: historicalDetail, jsonPointer: '/result' },
        ...(Object.hasOwn(value, 'cleanupFailed') ? { cleanupFailed: value.cleanupFailed } : {}),
        ...(value.error ? { error: { ...value.error } } : {}),
        shortened: true, detail: historicalDetail };
      if (!fits(compact) && typeof compact.error?.message === 'string')
        compact.error.message = shortenUtf8(compact.error.message, 128);
      if (!fits(compact) && compact.error) delete compact.error.message;
      if (fits(compact)) return { output: encode(compact), exitCode };
    }
    // Keep the existing lossless page recovery path for the live receipt just
    // observed. No replacement request or fabricated historical body is allowed.
    const recovery = { ok: false, kind: 'committed-request',
      projectId: original.projectId, requestId: original.requestId, actorId: original.actorId,
      committed: true, asOf: historicalReceipt.at, revision: original.revision,
      eventSeq: original.eventSeq,
      ...(historicalDetail === undefined ? {} : { detail: historicalDetail }),
      ...(Object.hasOwn(value, 'cleanupFailed') ? { cleanupFailed: value.cleanupFailed } : {}),
      error: { code: value.error?.code ?? 'OUTPUT_ID_BUDGET_EXCEEDED',
        ...(value.error?.causeCode === undefined ? {} : { causeCode: value.error.causeCode }) },
      shortened: true,
      next: 'Use request show with this request ID and --offset 0 for the complete receipt.' };
    requireValue(fits(recovery), 'OUTPUT_ID_BUDGET_EXCEEDED',
      'The complete request lookup identity exceeds its recovery frame.');
    return { output: encode(recovery), exitCode: 1 };
  };
  const finishOutput = (value, exitCode = 0, { includeAcceptance = false, includeAssignmentStatus = false } = {}) => {
    if (nativeHistoricalReceipt()) return historicalOutput(value, exitCode, { publish: true });
    const writeDetail = profile && !outboxCommand && !sourceCommand && !doctorCommand &&
      !preflightCommand && !taskListCommand &&
      !(value.ok === false && hasRetainedObservation())
      ? detailWriter(profile, { operationContext: detailOperationContext }) : undefined;
    if (completedVerification && Buffer.byteLength(JSON.stringify(value) + '\n') > MAX_OUTPUT_BYTES) {
      // Keep the only usable proof reference inline, even when the full result needs a page.
      const facts = taskVerificationFacts(completedVerification);
      value = value.error ? { ok: false, ...facts, error: { code: value.error.code } }
        : { ok: true, kind: 'verification', ...facts, shortened: true, detail: writeDetail(value) };
    }
    const output = formatTaskReceipt(lifecyclePresentation(value), {
      receipt: committedMutationFacts ? committedResult : undefined, committed: committedEvidence,
      actorId: actor?.sessionUuid, includeAcceptance, includeAssignmentStatus,
      // An observation document cannot stand in for the complete task result.
      writeDetail: writeDetail ? () => writeDetail(value) : undefined,
    });
    if (!taskStartCommand || !committedResult || !value.task) return { output: pickupLine(profile, actor, value, output, deliveryRead), exitCode };
    // The nested task is current. Admission coordinates belong to the original
    // callback result and must survive the generic task projection unchanged.
    const projected = JSON.parse(output);
    for (const key of ['committed', 'replayed', 'revision', 'eventSeq', 'note']) delete projected[key];
    const facts = recoveryFacts();
    let retained = JSON.stringify({ ...projected, ...facts }) + '\n';
    if (Buffer.byteLength(retained, 'utf8') > MAX_OUTPUT_BYTES) {
      requireValue(typeof projected.detail === 'string', 'OUTPUT_ID_BUDGET_EXCEEDED',
        'The complete task-start admission facts require the original result detail.');
      // Reuse only the whole-result detail already published by this output.
      // Never truncate identities or publish a second detail while compacting.
      retained = JSON.stringify({ ok: value.ok !== false, ...facts,
        shortened: true, detail: projected.detail }) + '\n';
    }
    requireValue(Buffer.byteLength(retained, 'utf8') <= MAX_OUTPUT_BYTES,
      'OUTPUT_ID_BUDGET_EXCEEDED', 'The complete task-start admission facts exceed the output budget.');
    return { output: retained, exitCode };
  };
  const finishStoreRead = (value, options = {}) => {
    const reader = store;
    store = undefined;
    let closeFailed = false;
    try { reader.close(); }
    catch { closeFailed = true; }
    // A read has no mutation receipt. Keep its known value and publish it once,
    // after required cleanup, through the ordinary bounded formatter.
    return finishOutput(closeFailed ? {
      ...value, ok: false, cleanupFailed: true,
      error: { code: 'STORE_CLOSE_FAILED',
        message: 'The read completed, but the local store could not close cleanly.' },
    } : value, closeFailed ? 1 : 0, options);
  };
  const startAdmissionFacts = () => {
    if (!taskStartCommand || !committedResult) return {};
    const run = committedResult.task?.run;
    return {
      requestId: committedResult.requestId,
      committed: true,
      taskId: committedResult.task?.id ?? committedResult.target?.id,
      revision: committedResult.task?.revision ?? committedResult.revision,
      eventSeq: committedResult.eventSeq,
      ...(run ? { runId: run.runId, receiptRef: run.receiptRef }
        : committedResult.result?.runId === undefined ? {} : { runId: committedResult.result.runId }),
    };
  };
  const recoveryFacts = () => ({
    ...(completedVerification ? taskVerificationFacts(completedVerification)
      : verificationDispatched ? { taskId: verificationTaskId, requestRecorded: false, dispatched: true, effect: 'unknown' } : {}),
    ...(historicalReceipt ? { kind: 'committed-request', asOf: historicalReceipt.at } : {}),
    ...(committedReplayed === undefined ? {} : { replayed: committedReplayed }),
    ...startAdmissionFacts(),
    ...(committedMutationFacts ?? {}),
    ...observedOperationFacts(trustedLaunch, recoveryInspection, observationOnly),
  });
  const failureOutput = (value) => {
    if (historicalLookupFailure) return requestPageFailure(historicalLookupFailure.error, {
      input: { requestId }, profile, journal: historicalLookupFailure.journal,
      ...(historicalLookupFailure.journal ? { kind: 'committed-request' } : {}),
      cleanupFailed: value.cleanupFailed === true,
    });
    if (nativeHistoricalReceipt()) return historicalOutput(value, 1);
    if (committedMutationFacts || committedEvidence) {
      const presented = lifecyclePresentation(value);
      let output = JSON.stringify(presented) + '\n';
      if (Buffer.byteLength(output, 'utf8') > MAX_OUTPUT_BYTES)
        output = JSON.stringify(compactTaskFailure(presented, {
          receipt: committedResult, committed: committedEvidence })) + '\n';
      requireValue(Buffer.byteLength(output, 'utf8') <= MAX_OUTPUT_BYTES,
        'OUTPUT_ID_BUDGET_EXCEEDED', 'The complete known task receipt facts exceed the output budget.');
      return { output, exitCode: 1 };
    }
    try { return finishOutput(value, 1); }
    catch {
      const details = lifecyclePublicationFailureDetails(value.error);
      const fallback = { ...lifecyclePresentation(value),
        error: { code: value.error.code, message: shortenUtf8(value.error.message, 128),
          ...(value.error.causeCode === undefined ? {} : { causeCode: value.error.causeCode }),
          ...(details && Object.keys(details).length ? { details } : {}) },
        detailUnavailable: true };
      let output = JSON.stringify(fallback) + '\n';
      if (Buffer.byteLength(output, 'utf8') > MAX_OUTPUT_BYTES) {
        // Diagnostic text is optional; operation identities and recovery facts are not.
        delete fallback.error.message;
        output = JSON.stringify(fallback) + '\n';
      }
      if (Buffer.byteLength(output, 'utf8') > MAX_OUTPUT_BYTES) {
        delete fallback.detailUnavailable;
        output = JSON.stringify(fallback) + '\n';
      }
      if (historicalReceipt && Buffer.byteLength(output, 'utf8') > MAX_OUTPUT_BYTES) {
        // The escaped request and task IDs may not fit together. Keep the
        // complete lookup key and point to the existing lossless receipt pages.
        output = JSON.stringify({
          ok: false, kind: 'committed-request', requestId, committed: true,
          asOf: historicalReceipt.at, eventSeq: value.eventSeq, revision: value.revision,
          error: { code: value.error.code },
          next: 'Use request show with this request ID and --offset 0 for the complete receipt.',
        }) + '\n';
      }
      return { output, exitCode: 1 };
    }
  };
  const mutationOptions = { includeOutcome: true };
  const mutationOutput = ({ result, replayed, queue }, presentation = {}, expected = {}) => {
    const facts = taskReceiptFacts(result, { requestId, projectId: profile.projectId,
      actorId: actor.sessionUuid, ...expected });
    requireValue(facts && typeof replayed === 'boolean', 'TASK_OPERATION_RESULT_INVALID',
      'The task service did not return its complete request result.');
    if (Object.hasOwn(result, 'target')) {
      committedMutationFacts = facts;
      if (result.operation === 'technical_review') presentation = { ...presentation,
        ...(facts.result.reviewRef === undefined ? {} : { reviewRef: facts.result.reviewRef }),
        ...(facts.result.decision === undefined ? {} : { reviewDecision: facts.result.decision }) };
    }
    committedResult = result;
    committedReplayed = replayed;
    return finishOutput({ ok: true, ...result, ...presentation, ...(queue && { queue }), replayed });
  };
  const onReplayMatch = history => {
    const expected = { requestId, projectId: profile.projectId, actorId: actor.sessionUuid,
      ...mutationErrorBinding };
    if (history.committed) {
      committedEvidence = projectMatchedTaskCommit(history.fingerprint, expected);
      requireValue(committedEvidence, 'TASK_OPERATION_RESULT_INVALID',
        'Matched history did not retain a valid native fingerprint.');
    } else {
      const facts = taskReceiptFacts(history.receipt?.result, {
        ...expected, ...(expected.targetId === undefined ? {} : { taskId: expected.targetId }),
      });
      requireValue(facts, 'TASK_OPERATION_RESULT_INVALID', 'Matched history did not retain its original short result.');
      committedMutationFacts = facts;
      committedResult = history.receipt.result;
      committedReplayed = true;
    }
    mutationIntentCompared = true;
    if (taskLifecycleCommand && history.observation) recoveryInspection = history.observation;
    const observed = lifecyclePresentation(observedOperationFacts(null, recoveryInspection));
    const taskId = committedEvidence?.committed.target.id ?? committedMutationFacts.taskId;
    mutationErrorBinding = { ...mutationErrorBinding, targetId: taskId };
    // These maximum counters/cause bytes are serialization reserves, never facts.
    const recoveryFits = committedEvidence
      ? Buffer.byteLength(JSON.stringify(compactTaskFailure({
        ...observed, cleanupFailed: true,
        error: { code: 'RESULT_COMMITTED_OUTPUT_FAILED', causeCode: 'X'.repeat(96) },
      }, { committed: { ...committedEvidence, currentRevision: Number.MAX_SAFE_INTEGER } })) + '\n', 'utf8') <= MAX_OUTPUT_BYTES
      : taskRecoveryFits({ requestId, taskId }, observed);
    requireValue(recoveryFits, 'OUTPUT_ID_BUDGET_EXCEEDED',
      'The complete matched task and request identities cannot fit the bounded recovery reply.');
  };
  let parsed;
  try {
    parsed = parseArgs(args);
    const { flags, positional } = parsed;
    if (flags.version) return finishOutput({ ok: true, version: VERSION, status: 'RELEASE_CANDIDATE' });
    const delegated = ['game', 'usage', 'agents'].includes(positional[0]);
    const helpOnly = flags.help || positional.length === 0 || positional[0] === 'help' ||
      (delegated && (positional[1] === undefined || positional[1] === 'help' ||
        (positional[0] === 'game' && ['observer', 'checkpoint'].includes(positional[1]) &&
          (positional[2] === undefined || positional[2] === 'help'))));
    if (!helpOnly && flags.project !== undefined &&
        !(positional[0] === 'task' && TASK_AUTHOR_ACTIONS.has(positional[1]))) required(flags, 'project');
    if (['look', 'ai', 'knowledge', 'handoff', 'directive', 'resource', 'files', 'session', 'cleanup'].includes(positional[0])) {
      const { invoke, help, requiresArtifactRoots } = await import('./workers/gateway.mjs');
      const [scope, action] = positional;
      if (flags.help || !action || action === 'help') return finishOutput(help(scope));
      requireValue(positional.length === 2 && Object.keys(flags).every(k =>
        ['project','agent-id','agent','input','offset','snapshot'].includes(k)), 'ARGUMENT_INVALID', 'See command help.');
      actor = identity(flags, env);
      profile = discoverProject(cwd, flags.project, {
        purpose: 'task', capability: 'task', resolveArtifactRoots: requiresArtifactRoots(scope, action),
      });
      const value = await invoke(profile, actor, scope, { action, input: flags.input, snapshot: flags.snapshot,
        offset: flags.offset === undefined ? 0 : integer(flags.offset, 'offset') },
        item => Buffer.byteLength(JSON.stringify(item)) < MAX_OUTPUT_BYTES, false, operationContext);
      return { output: JSON.stringify(value) + '\n', exitCode: value.ok ? 0 : 1 };
    }
    if (positional[0] === 'game') return runGameCLI({ flags, positional }, { cwd, env, operationContext });
    if (positional[0] === 'usage') return runUsageCLI({ flags, positional }, { cwd, env, operationContext });
    if (positional[0] === 'agents') return runAgentCensusCLI({ flags, positional }, { cwd, env, operationContext });
    if (flags.help && positional[0] === 'source' && ['find', 'paths'].includes(positional[1])) {
      const find = positional[1] === 'find';
      return finishOutput({
        ok: true, version: VERSION, kind: 'source-' + positional[1] + '-help',
        usage: 'nomera-shift source ' + (find ? 'find PATH' : 'paths DIR') + ' --literal TEXT --project PATH ' +
          (find ? '[--sha256 HASH] ' : '') + '[--offset N --snapshot HASH] [--limit N]',
        paging: (find ? 'Offset is a UTF-8 byte position.' : 'Offset counts matching paths.') +
          ' Repeat the literal with nextOffset and snapshot until nextOffset is null. Limit 1 to 100, default 20.',
        example: 'nomera-shift source ' + (find ? 'find src/boat.md' : 'paths src') + ' --literal boat --limit 1 --project .',
      });
    }
    if (flags.help && positional[0] === 'source' && positional[1] === 'list') return finishOutput({
      ok: true, version: VERSION, kind: 'source-list-help',
      usage: 'nomera-shift source list DIR --project PATH [--count-before UTC [--count-extensions EXTS]] [--offset N --snapshot HASH] [--limit N]',
      counts: 'Count permitted files modified strictly before the UTC instant across the entire directory. The list itself is unchanged.',
      extensions: 'Optional comma-separated extensions such as .md,.txt require --count-before. Matching is case-insensitive.',
      paging: 'Repeat the same options with nextOffset as --offset and snapshot as --snapshot. Limit 1 to 100, default 20.',
      example: 'nomera-shift source list src --count-before 2026-12-05T17:21:00Z --count-extensions .md,.txt --project .',
    });
    if (flags.help && positional[0] === 'task' && positional[1] === 'create') {
      return finishOutput({ ok: true, version: VERSION, kind: 'task-create-help',
        usage: [
          'nomera-shift task create --title TEXT --acceptance TEXT [--artifact PATH --sha256 HASH | --deployment ID]',
          'nomera-shift task create --title TEXT --acceptance TEXT --review-subject PATH --review-sha256 HASH --review-revision REV --review-authors UUID[,UUID...]',
        ],
        optional: '--id ID --role ROLE --resource ID --source REF --priority N --next TEXT --depends-on ID[,ID...] --requires-author-acceptance',
        globals: '--project PATH --agent-id UUID --agent NAME --request-id ID',
        independentReview: 'All four review options are required together and exclude artifact/deployment criteria. They pin declared authors, revision and subject bytes; they grant no reviewer authority. Review and finish rehash the confined subject. Use a new task for a changed subject.',
      });
    }
    if (flags.help && positional[0] === 'task' && positional[1] === 'renew') return finishOutput({
      ok: true, version: VERSION, kind: 'task-renew-help',
      usage: ['nomera-shift task renew ID --renewal-number N --progress TEXT --evidence REF [--next TEXT]'],
      globals: '--project PATH --agent-id UUID --agent NAME --request-id ID --revision N --assignment ID --generation N',
      fences: 'Copy assignment.renewalNumber from task show without incrementing it (0 stays 0). Supply --revision, --assignment and --generation with --request-id.',
      replay: 'Retain the same request ID, identity, operands and original renewal number after a lost reply. Never substitute the current counter to retry.',
      behavior: 'Store returns the committed renewal number and expiry. A fresh renewal advances its independent counter without a task revision or journal event.',
    });
    if (flags.help && positional[0] === 'task' && positional[1] === 'release') return finishOutput({
      ok: true, version: VERSION, kind: 'task-release-help',
      usage: 'nomera-shift task release TASK_ID --reason TEXT --next TEXT --revision N --assignment ID --generation N [--evidence REF]',
      globals: '--project PATH --agent-id UUID --agent NAME --request-id ID',
      fences: 'Use the observed revision, assignment ID and generation for a fresh release. Omitted generation is preserved only for historical receipt replay.',
      behavior: 'Keep task, evidence and run. No start or stop. On an expired last assignment (MAX_SAFE_INTEGER - 1), a coordinator releasing an active task with a pending run must obtain a verified terminal result through automatic inspection.',
      replay: 'Repeat the exact original request ID, identity, fences and operands. A committed replay does not release a later assignment.',
    });
    if (flags.help && positional[0] === 'brief') return finishOutput({
      ok: true, usage: 'nomera-shift brief [--task ID | --role ID | --me | --takeovers] [--offset N --snapshot HASH]',
      identity: 'Use --agent-id UUID --agent NAME for personal work and takeover advice.',
      result: 'Project goal/currentPriority null means unset. Follow detail via details show, or brief --task ID. If nextUpdate.noteOffset is zero, the first detail page starts with lastNote. Notes do not replace the plan. No claim or process inspection.',
    });
    if (flags.help && positional[0] === 'task' && TASK_AUTHOR_ACTIONS.has(positional[1])) {
      const operation = positional[1];
      return finishOutput({ ok: true, version: VERSION, kind: 'task-' + operation + '-help',
        usage: operation === 'edit'
          ? 'nomera-shift task edit TASK_ID --changes JSON --revision N [--reason TEXT]'
          : operation === 'close-as-not-relevant'
            ? 'nomera-shift task close-as-not-relevant TASK_ID --reason TEXT --revision N (--assignment ID | --unassigned) --generation N'
            : operation === 'reopen'
              ? 'nomera-shift task reopen TASK_ID --reason TEXT [--next TEXT] --revision N (--assignment ID | --unassigned) --generation N'
              : 'nomera-shift task takeover TASK_ID --reason TEXT --next TEXT --revision N (--assignment ID | --missing-id) --generation N',
        fields: operation === 'edit'
          ? 'Closed changes: title, source, priority (0..4), criterion, dependencies, blocker, next, role, resource. Strings keep their exact text; title/source/next use native 10000-UTF16 bounds, source/next may be empty. Clearing blocker requires reason; role/resource edits require an explicit assignment form.'
          : operation === 'takeover'
            ? 'The native clock must establish an expired assignment; current profile policy must allow takeover. Reason and next are nonblank. No process inspection, start or restart.'
            : operation === 'reopen'
              ? 'Reopen the stored task with the supplied reason and assignment fence. Native Store retains the original history and operation.'
              : 'Reason is required. Native cancellation retains any existing operation and checks the supplied assignment; it does not stop a process.',
        fences: 'Fresh ownership changes require an assignment form and --generation N. Takeover accepts --missing-id for a retained unnamed assignment only. Literal --assignment null stays an ID. Omitted generation is preserved for historical replay.',
        globals: '--project PATH --agent-id UUID --agent NAME [--request-id ID]',
        replay: 'Task/request IDs are exact nonblank strings up to 200 UTF-16 units. Omitted request ID is generated once. Recover with the same command, request ID, actor, revision, optional fences and operands; native receipt lookup precedes fresh authority.',
        input: 'The complete argv and normalized JSON each fit 65536 UTF-8 bytes. An impossible complete application receipt is refused before profile or Store dispatch.',
      });
    }
    if (flags.help && positional[0] === 'task' && positional[1] === 'claim') return finishOutput({
      ok: true, version: VERSION, kind: 'task-claim-help',
      usage: 'nomera-shift task claim TASK_ID [--prepare] --project PATH --agent-id UUID --agent NAME --request-id ID',
      preparation: '--prepare requires an explicitly admitted configured role and a fresh unassigned task with a named resource. It reserves assignment/capacity only; incomplete dependencies still prevent launch and finish.',
      continuation: 'role join may continue the same live preparation assignment without renewing it. Once prerequisites complete, ordinary continuation, start or finish can clear its preparation marker.',
      replay: 'Keep the original request ID, identity and prepare flag. A committed replay is historical and grants no new execution.',
    });
    if (flags.help && positional[0] === 'task' && positional[1] === 'next') return finishOutput({
      ok: true, version: VERSION, kind: 'task-next-help',
      usage: 'nomera-shift task next [--role ID] [--resource ID] [--skip ID] --project PATH [--agent-id UUID --agent NAME]',
      selection: 'With an identity, continue ready assignments first, then check held roles and other work by priority. Use --skip for one read. See selection.skipped and brief --task ID for reasons.',
      action: 'continue keeps the existing assignment. claim and takeover require a separate assignment command. Inspect a linked operation before starting anything.',
      scope: 'Optional policy.focusTaskIds limits personal recommendations. Without identity, only unassigned work is shown.',
    });
    if (flags.help && positional[0] === 'task' && positional[1] === 'list') return finishOutput({
      ok: true, version: VERSION,
      usage: 'nomera-shift task list --project PATH [--compact [--all]] [--state STATE] [--role ID] [--resource ID] [--literal TEXT] [--run-id ID] [--offset N --snapshot-id HASH --limit N]',
      filters: 'All filters combine with AND. state: exact task state; role/resource: exact IDs. literal: case-sensitive ID/title substring; run-id: exact current or historical run ID. Literal/run values: nonblank text, at most 200 UTF-8 bytes, no control characters.',
      continuation: 'Repeat the same filters with nextOffset as offset and the returned snapshotId. Limit 1 to 100, default 25. Ordinary pages may return fewer rows to fit 2048 bytes.',
      compact: 'Use --compact for JSON Lines (default 100). A header with columns precedes [id,state,revision] rows plus runMatch for --run-id. Add --all for one complete filtered snapshot without --limit or --offset. Each line is bounded separately.',
      result: 'Filtered totals/counts describe matches; sourceTotal describes all tasks. Run matches are marked current, history or current-and-history. Read task show/details before acting.',
      behavior: 'Reads the existing authority only. No initialization, claim, renewal, process inspection or restart.',
    });
    if (flags.help && positional[0] === 'request' && positional[1] === 'show') return finishOutput({
      ok: true, version: VERSION, kind: 'request-show-help',
      usage: 'nomera-shift request show REQUEST_ID [--offset N --snapshot HASH]',
      page: 'Use --offset 0 for a complete native receipt document in stable pages. Later pages repeat the same project/key, returned nextOffset and snapshot. Keys are exact nonblank strings up to 200 UTF-16 units.',
      result: 'Concatenate chunk text to EOF to reconstruct the exact JSON receipt plus LF. Offsets count UTF-8 bytes at character boundaries. The snapshot hashes those actual document bytes.',
      behavior: 'Explicit pages read existing authority once and close once. No initialization, mutation, inspection or detail artifact is created. Ordinary request show without page flags retains its existing summary/detail behavior.',
    });
    if (flags.help && positional[0] === 'role' && isRolePolicyAction(positional[1])) return finishOutput({
      ok: true, kind: 'role-policy-help',
      operations: 'role policy-seed | policy-update --delta JSON | create --definition JSON | update --definition JSON | retire ROLE',
      required: '--project PATH --agent-id UUID --request-id ID --policy-revision null|N',
      optional: '--owner-proof JSON (object; preserve the exact proof for replay)',
      behavior: 'Explicit full seed requires an unknown header. Store checks policy authority; optional ownerProof is passed unchanged with the real bound actor. Create/update submit complete definitions. Preserve exact operands, proof and request ID for replay.',
    });
    if (flags.help && positional[0] === 'task') {
      const operation = positional[1];
      const taskHelp = {
        finish: {
          usage: 'nomera-shift task finish TASK_ID --evidence REF',
          behavior: 'Submit an existing verification reference from task verify or accepted technical reviewRef from task review for completion. Current assignment, acceptance, dependencies and unresolved questions are still checked.',
        },
        transfer: {
          usage: 'nomera-shift task transfer TASK_ID --to-agent-id UUID --to-agent NAME --reason TEXT [--to-role ROLE]',
          behavior: 'The current holder transfers the task to the named actor. Existing role, capacity and assignment rules still apply.',
        },
        reassign: {
          usage: 'nomera-shift task reassign TASK_ID --to-agent-id UUID --to-agent NAME --reason TEXT [--to-role ROLE]',
          behavior: 'Reassign the task under the project coordinator policy. This does not bypass assignment or role capacity checks.',
        },
        review: {
          usage: 'nomera-shift task review TASK_ID --decision accepted|rejected --artifact REF --reason TEXT',
          behavior: 'Record a technical review for a manual/textual criterion under the project reviewer policy and return its reviewRef for task finish --evidence REF. A review does not itself finish the task or record author acceptance.',
        },
        verify: {
          usage: 'nomera-shift task verify TASK_ID',
          behavior: 'Verify a supported stored SHA or deployment criterion and return its verification reference; manual/textual criteria use task review. Does not finish, launch or record a Store request. Repeating the command verifies again.',
        },
      };
      if (Object.hasOwn(taskHelp, operation)) return finishOutput({
        ok: true, version: VERSION, kind: 'task-' + operation + '-help',
        ...taskHelp[operation],
        options: OPTIONS['task ' + operation].map(option => '--' + option),
        globals: '--project PATH --agent-id UUID [--agent NAME] [--request-id ID]',
        identity: operation === 'verify'
          ? 'NOMERA_SHIFT_SESSION_ID and NOMERA_SHIFT_AGENT are identity defaults. The request ID is returned but not recorded; retain the verification reference directly.'
          : 'NOMERA_SHIFT_SESSION_ID and NOMERA_SHIFT_AGENT are identity defaults. An omitted request ID is generated once; retain the returned ID for recovery.',
        fences: operation === 'verify'
          ? '[--revision N] [--assignment ID]. Supply the observed task coordinates when needed.'
          : '[--revision N] [--assignment ID] [--generation N]. Explicit fences use the observed task; omitted fences are resolved from the current task or original receipt.',
      });
    }
    if (flags.help && positional[0] === 'role') {
      const operation = positional[1];
      const roleHelp = {
        list: {
          usage: 'nomera-shift role list --project PATH [--offset N] [--limit N] [--snapshot TOKEN]',
          behavior: 'Read role coverage and continue with nextOffset when present. Assignment coverage alone does not establish process ownership or current agent activity.',
        },
        show: {
          usage: 'nomera-shift role show ROLE --project PATH',
          behavior: 'Read the selected role and its assignment coverage; use a returned detail reference for omitted fields.',
        },
        next: {
          usage: 'nomera-shift role next --project PATH [--role ROLE] [--wait-ms N] [--agent-id UUID] [--agent NAME]',
          behavior: 'Recommend eligible work without claiming it. --wait-ms accepts 1..60000; actor identity includes eligible continuation or expired-work candidates.',
        },
        join: {
          usage: 'nomera-shift role join --project PATH --agent-id UUID [--agent NAME] [--request-id ID] [--revision N] [--assignment ID] [--generation N] [--owner-proof JSON] [--policy-revision null|N]',
          behavior: 'Claim the highest-priority eligible work, continue the same live owned assignment, or take over expired work when project policy permits. This command accepts no role or task selector. Preserve the request ID, optional owner proof and supplied fences for recovery.',
        },
      };
      if (Object.hasOwn(roleHelp, operation)) return finishOutput({
        ok: true, version: VERSION, kind: 'role-' + operation + '-help',
        ...roleHelp[operation],
        options: OPTIONS['role ' + operation].map(option => '--' + option),
      });
      if (operation === undefined) return finishOutput({
        ok: true, version: VERSION, kind: 'role-help',
        usage: [
          'nomera-shift role list [--offset N] [--limit N] [--snapshot TOKEN]',
          'nomera-shift role show ROLE',
          'nomera-shift role next [--role ROLE] [--wait-ms N]',
          'nomera-shift role join',
          'nomera-shift role policy-seed --policy-revision null',
          'nomera-shift role policy-update --delta JSON --policy-revision null|N',
          'nomera-shift role create --definition JSON --policy-revision null|N',
          'nomera-shift role update --definition JSON --policy-revision null|N',
          'nomera-shift role retire ROLE --policy-revision null|N',
        ],
        project: '--project PATH',
        identity: '--agent-id UUID --agent NAME for join and policy writes; optional for reads.',
        requests: 'Retain --request-id ID for join; policy writes require it.',
        policy: 'nomera-shift role policy-seed | policy-update | create | update | retire --help',
        behavior: 'list/show/next read coverage or recommendations; join claims, continues or takes over eligible expired work under project policy. Use an operation with --help for its inputs.',
      });
    }
    if (flags.help && positional[0] === 'blockers') return finishOutput({
      ok: true, usage: 'nomera-shift blockers [--task ID | --role ID | --me] [--page PAGE] --project PATH [--agent-id UUID --agent NAME]',
      examples: ['nomera-shift blockers --project .', 'nomera-shift blockers --task build --project .'],
      stalls: 'Add --stalls for repeated steps, current errors, review returns, waits and coverage.',
      result: 'Overview or unmet graph. Repeat the selector and caller with --page. On stale restart. See task show ID or details show REF.',
      counts: 'Distinct dependents and tasks losing their last prerequisite if this task completes. Other gates can remain. No automatic claim or launch.',
    });
    if (flags.help && positional[0] === 'changes') return finishOutput({
      ok: true, usage: 'nomera-shift changes [--task ID | --role ID | --me] [--after POINT | --page PAGE] --project PATH [--agent-id UUID --agent NAME]',
      examples: ['nomera-shift changes --project .', 'nomera-shift changes --project . --page "$PAGE"', 'nomera-shift changes --project . --after "$POINT"'],
      state: 'First call sets baseline. Follow page with --page and identical selector/caller. Save only final point in STATE. Next chat uses it as --after. On stale retry last point. On gap inspect history and rebaseline.',
      details: 'Use task show ID, history --after-seq N (seq minus one), or details show REF. Current samples are separate from events.',
    });
    if (flags.help || positional.length === 0 || positional[0] === 'help') return finishOutput(help());
    const group = positional[0];
    const action = positional[1];
    const rolePolicyCommand = group === 'role' && isRolePolicyAction(action);
    // Role-next keeps one context through discovery, polling and result rendering.
    const roleNextContextCommand = group === 'role' && action === 'next';
    outboxCommand = group === 'outbox';
    sourceCommand = group === 'source';
    doctorCommand = group === 'doctor';
    preflightCommand = group === 'command';
    taskListCommand = group === 'task' && action === 'list';
    taskAuthorCommand = group === 'task' && TASK_AUTHOR_ACTIONS.has(action);
    taskVerificationCommand = group === 'task' && action === 'verify';
    taskStartCommand = group === 'task' && action === 'start';
    taskStartIntentCommand = taskStartCommand && flags['intent-only'] === true;
    taskLifecycleCommand = group === 'task' && ['start', 'wait', 'resume'].includes(action);
    requestPageCommand = group === 'request' && action === 'show' &&
      (Object.hasOwn(flags, 'offset') || Object.hasOwn(flags, 'snapshot'));
    const command = ['task', 'role', 'request', 'details', 'outbox', 'source', 'deployment', 'command'].includes(group) ? group + ' ' + action : group;
    deliveryRead = ['task next', 'task show', 'brief', 'changes', 'blockers'].includes(command);
    requireValue(Object.hasOwn(OPTIONS, command), 'COMMAND_UNKNOWN', 'Unknown command. Run nomera-shift --help.');
    if (group === 'task' && MUTATIONS.has(action) && action !== 'start')
      mutationErrorBinding = { operation: action, targetId: action === 'create' ? flags.id : positional[2] };
    else if (group === 'role' && action === 'join') mutationErrorBinding = { operation: 'role-join' };
    const inspection = group === 'changes' || group === 'blockers';
    const sourceOnlyInit = group === 'init' && flags['source-only'] === true;
    const allowed = new Set(sourceOnlyInit ? ['project', 'id', 'source-only', 'help', 'version']
      : [...(rolePolicyCommand ? ['project', 'agent-id', 'agent', 'request-id', 'help', 'version']
        : inspection || outboxCommand || sourceCommand || doctorCommand || taskListCommand || group === 'brief' ? ['project', 'agent-id', 'agent', 'help', 'version'] : GLOBAL_FLAGS), ...OPTIONS[command]]);
    for (const key of Object.keys(flags)) requireValue(allowed.has(key), 'OPTION_UNKNOWN', 'Option --' + key + ' is not valid for this command.');
    const taskOwnerContext = group === 'task' && !taskAuthorCommand &&
      (Object.hasOwn(TASK_OPERATION_REGISTRY, action) || action === 'start')
      ? normalizeTaskOwnerContextCLI(flags, action) : {};
    const roleJoinOwnerContext = command === 'role join' ? normalizeTaskOwnerContextCLI(flags, 'role-join') : {};
    // A missing counter never becomes a fresh snapshot read or a legacy zero.
    const explicitRenewalNumber = group === 'task' && action === 'renew'
      ? integer(required(flags, 'renewal-number'), 'renewal-number') : undefined;
    if (inspection) {
      detailOperationContext = createExecutionContext({ operationContext });
      requireValue(positional.length === 1, 'ARGUMENT_INVALID', 'See command help.');
      if (flags['agent-id'] !== undefined || flags.agent !== undefined || env.NOMERA_SHIFT_SESSION_ID) actor = identity(flags, env);
      const input = optionalValues(flags, { task: 'task', role: 'role', me: 'me', after: 'after', page: 'page', stalls: 'stalls' });
      const { validateSelection } = await import('./inspection.mjs');
      validateSelection(input, actor);
      const read = group === 'changes' ? (await import('./changes.mjs')).readChanges
        : (await import('./blockers.mjs')).readBlockers;
      profile = discoverProject(cwd, flags.project, { purpose: 'task', capability: 'task', resolveArtifactRoots: false },
        { operationContext: detailOperationContext });
      return finishOutput(read(profile, input, actor, detailOperationContext,
        value => Buffer.byteLength(JSON.stringify(value) + '\n') <= 1792));
    }
    if (group === 'brief') {
      detailOperationContext = createExecutionContext({ operationContext });
      requireValue(positional.length === 1, 'ARGUMENT_INVALID', 'Use brief --help.');
      if (flags['agent-id'] || flags.agent || env.NOMERA_SHIFT_SESSION_ID) actor = identity(flags, env);
      const input = optionalValues(flags, { task: 'task', role: 'role', me: 'me', takeovers: 'takeovers', snapshot: 'snapshot' });
      if (flags.offset !== undefined) input.offset = integer(flags.offset, 'offset');
      const { readBrief, briefScope } = await import('./brief.mjs');
      briefScope(input, actor);
      profile = discoverProject(cwd, flags.project, { purpose: 'task', capability: 'task', resolveArtifactRoots: false },
        { operationContext: detailOperationContext });
      const result = readBrief(profile, input, actor, detailOperationContext,
        value => Buffer.byteLength(JSON.stringify(value) + '\n') <= 1792);
      return finishOutput(result);
    }
    if (outboxCommand) {
      detailOperationContext = createExecutionContext({ operationContext });
      requireExecutionBudget(detailOperationContext);
    }
    if (outboxCommand && action === 'send') {
      const refusal = storedTextRefusal({ title: flags.title, text: flags.text }, flags.agent || env.NOMERA_SHIFT_AGENT);
      if (refusal) return { output: JSON.stringify(refusal) + '\n', exitCode: 1 };
    }
    if (rolePolicyCommand) {
      const fits = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8') <= MAX_OUTPUT_BYTES;
      let input;
      try {
        const context = createExecutionContext({ operationContext });
        requireExecutionBudget(context);
        input = normalizeRolePolicyCLI(action, positional, flags);
        actor = identity(flags, env);
        const refusal = storedTextRefusal(input, actor.name);
        if (refusal) return { output: JSON.stringify(refusal) + '\n', exitCode: 1 };
        requireExecutionBudget(context);
        profile = discoverProject(cwd, flags.project, {
          purpose: 'task', capability: 'roles', resolveArtifactRoots: true,
          validateCapabilityProfiles: false,
        }, { operationContext: context });
        const value = await runRolePolicyCaller(profile, input, actor, {
          operationContext: context, openStore, writerFactory: detailWriter, fits,
        });
        return { output: JSON.stringify(value) + '\n', exitCode: value.ok ? 0 : 1 };
      } catch (error) {
        const value = rolePolicyFailure(error, { profile, input }, fits);
        return { output: JSON.stringify(value) + '\n', exitCode: 1 };
      }
    }
    if (taskAuthorCommand) {
      detailOperationContext = createExecutionContext({ operationContext });
      requireExecutionBudget(detailOperationContext);
      const definition = TASK_OPERATION_REGISTRY[action];
      const operationFlags = Object.fromEntries(Object.entries(flags).filter(([key]) =>
        Object.hasOwn(definition.cli.optionFields, key) || definition.cli.booleanFlags.includes(key)));
      if (!Object.hasOwn(operationFlags, 'request-id')) operationFlags['request-id'] = randomUUID();
      requireExecutionBudget(detailOperationContext);
      taskAuthorInput = normalizeTaskOperationCLI({ positional, flags: operationFlags });
      requestId = taskAuthorInput.requestId;
      if (!taskRecoveryFits(taskAuthorInput)) return taskAuthorControlRefusal(taskAuthorInput);
      if (Object.hasOwn(flags, 'project')) requireValue(flags.project.trim().length > 0,
        'ARGUMENT_INVALID', '--project must be a nonblank path when supplied.');
      if (Object.hasOwn(flags, 'agent-id')) requireValue(UUID.test(flags['agent-id']),
        'AGENT_ID_REQUIRED', 'An explicit --agent-id must be a session UUID.');
      if (Object.hasOwn(flags, 'agent')) requireValue(flags.agent.trim().length > 0 && flags.agent.length <= 200,
        'AGENT_NAME_INVALID', 'An explicit --agent must contain 1–200 UTF-16 units.');
      actor = identity(flags, env);
      requireExecutionBudget(detailOperationContext);
    }
    if ((group === 'task' && (MUTATIONS.has(action) || taskVerificationCommand)) || command === 'role join') {
      const { project, agent, ...options } = flags;
      const names = TASK_OPERATION_REGISTRY[action]?.cli.optionFields;
      const input = taskAuthorInput ?? { taskId: positional[2], questionId: positional[3],
        ...Object.fromEntries(Object.entries(options).map(([key, value]) =>
          [names?.[key] ?? (key === 'request-id' ? 'requestId' : key), value])) };
      const refusal = storedTextRefusal(input, agent || env.NOMERA_SHIFT_AGENT);
      if (refusal) return { output: JSON.stringify(refusal) + '\n', exitCode: 1 };
    }
    if (requestPageCommand) {
      detailOperationContext = createExecutionContext({ operationContext });
      requireExecutionBudget(detailOperationContext);
      requestPageInput = normalizeRequestPageCLI(args, { flags, positional });
      requireExecutionBudget(detailOperationContext);
    }
    const roleWaitMs = flags['wait-ms'] === undefined ? undefined : integer(flags['wait-ms'], 'wait-ms', { min: 1, max: 60000 });
    const roleWaitProject = roleWaitMs === undefined ? undefined : path.resolve(cwd, required(flags, 'project'));
    // Selected task operations retain one budget through discovery, storage and details.
    if (sourceCommand || doctorCommand || group === 'details' || group === 'history' ||
        group === 'deployment' || preflightCommand || taskVerificationCommand ||
        taskStartCommand || taskLifecycleCommand || roleNextContextCommand ||
        (group === 'role' && ['join', 'list', 'show'].includes(action)) ||
        (group === 'task' && ['show', 'next', 'finish', 'comment', 'claim', 'transfer',
          'question-read', 'question-resolve', 'author-accept', 'create', 'review', 'renew', 'bind-resource',
          'reassign', 'release'].includes(action)) ||
        (group === 'request' && action === 'show' && !requestPageCommand)) {
      detailOperationContext = createExecutionContext(roleNextContextCommand && operationContext === undefined
        ? { deadlineMs: Math.max(30000, roleWaitMs ?? 0) } : { operationContext });
      requireExecutionBudget(detailOperationContext);
    }
    if (group === 'task' && action === 'release') {
      requestId = Object.hasOwn(flags, 'request-id')
        ? taskIdentifier(flags['request-id'], 'request-id') : randomUUID();
      const recovery = { requestId, taskId: positional[2] };
      if (!taskRecoveryFits(recovery)) return taskAuthorControlRefusal(recovery);
    } else if (!taskAuthorCommand && Object.hasOwn(flags, 'request-id')) {
      const taskWrite = group === 'task' && MUTATIONS.has(action) && !taskLifecycleCommand;
      const taskRequest = (group === 'task' && MUTATIONS.has(action)) ||
        command === 'role join' || taskVerificationCommand;
      requestId = taskRequest ? taskIdentifier(flags['request-id'], 'request-id')
        : identifier(flags['request-id'], 'request-id');
      if (taskWrite) {
        const taskId = action === 'create' ? flags.id : positional[2];
        // Store-generated task IDs are short. Reserve the actual supplied pair before any dispatch.
        if (taskId?.length <= 200 && !taskRecoveryFits({ requestId, taskId })) {
          return taskAuthorControlRefusal({ requestId, taskId });
        }
      }
    }
    if (group === 'task' && action === 'wait') {
      requireValue(positional.length === 3, 'ARGUMENT_INVALID', 'The command requires the task ID.');
      taskIdentifier(positional[2], 'task ID');
    }
    if (group === 'task' && action === 'next') {
      for (const field of ['role', 'resource', 'skip']) {
        const value = flags[field];
        if (value === undefined) continue;
        requireValue(typeof value === 'string' && value.trim().length > 0 && value.length <= 200,
          'ARGUMENT_INVALID', '--' + field + ' must contain 1–200 characters.');
      }
      requireValue(positional.length === 2, 'ARGUMENT_INVALID', 'task next does not accept a task ID.');
    }
    let inventoryPage;
    if (taskListCommand) {
      requireValue(positional.length === 2, 'ARGUMENT_INVALID', 'task list does not accept a task ID.');
      required(flags, 'project');
      requireValue(!flags.all || (flags.compact && flags.limit === undefined && flags.offset === undefined),
        'ARGUMENT_INVALID', '--all requires --compact and cannot be combined with --limit or --offset.');
      inventoryPage = {
        offset: flags.offset === undefined ? 0 : integer(flags.offset, 'offset'),
        ...(flags.all ? {} : { limit: flags.limit === undefined ? (flags.compact ? 100 : 25)
          : integer(flags.limit, 'limit', { min: 1, max: 100 }) }),
        ...(flags['snapshot-id'] === undefined ? {} : { snapshotId: flags['snapshot-id'] }),
        ...(flags.literal === undefined ? {} : { literal: flags.literal }),
        ...(flags['run-id'] === undefined ? {} : { runId: flags['run-id'] }),
        ...(flags.state === undefined ? {} : { state: flags.state }),
        ...(flags.role === undefined ? {} : { role: flags.role }),
        ...(flags.resource === undefined ? {} : { resource: flags.resource }),
      };
      normalizeInventoryFilter(inventoryPage);
      requireValue(inventoryPage.snapshotId === undefined || inventoryPage.snapshotId.length > 0,
        'INVENTORY_PAGE_INVALID', 'snapshotId must be a nonempty string.');
      requireValue(inventoryPage.offset === 0 || inventoryPage.snapshotId !== undefined,
        'INVENTORY_SNAPSHOT_REQUIRED', 'A later page requires the first page snapshotId.');
      detailOperationContext = createExecutionContext({ operationContext });
      requireExecutionBudget(detailOperationContext);
    }
    if (group === 'init') {
      requireValue(positional.length === 1, 'ARGUMENT_INVALID', 'init does not accept positional arguments.');
      if (flags.runner !== undefined) requireValue(flags.runner.trim().length > 0,
        'ARGUMENT_INVALID', '--runner must be a nonblank path when supplied.');
      detailOperationContext = createExecutionContext({ operationContext });
      const destination = path.resolve(cwd, sourceOnlyInit ? required(flags, 'project') : flags.project || '.');
      const options = sourceOnlyInit ? {
        ...(flags.id === undefined ? {} : { id: flags.id }),
      } : {
        ...(flags.id === undefined ? {} : { id: flags.id }),
        ...(flags['artifact-root'] === undefined ? {} : { artifactRoots: [flags['artifact-root']] }),
        ...(flags.runner === undefined ? {} : { runnerModule: flags.runner }),
        ...(flags.team === undefined ? {} : { team: flags.team }),
      };
      const initialized = await initializeProjectState(destination, options, {
        sourceOnly: sourceOnlyInit, operationContext: detailOperationContext, openStore,
      });
      if (!sourceOnlyInit) profile = initialized.profile;
      if (!initialized.ok) {
        initialization = initialized.initialization ?? null;
        throw initialized.error;
      }
      if (!sourceOnlyInit) initialization = initialized.initialization;
      return finishOutput(initialized.value);
    }
    // Diagnostics and source discovery require an explicit project. Ambiguous
    // ancestor discovery must not expose unrelated private project paths.
    if (doctorCommand || (sourceCommand && ['list', 'find', 'paths'].includes(action))) required(flags, 'project');
    const profileOptions = {
      purpose: sourceCommand ? 'source' : doctorCommand ? 'doctor' : 'task',
      capability: sourceCommand ? 'source' : doctorCommand ? 'doctor' : outboxCommand ? 'outbox'
        : group === 'role' ? 'roles' : group === 'deployment' ? 'deployment'
          : group === 'command' ? 'command' : group === 'details' ? 'artifacts' : 'task',
      resolveArtifactRoots: !sourceCommand && !doctorCommand && !taskListCommand && !requestPageCommand &&
        !outboxCommand && group !== 'deployment' && group !== 'details' && group !== 'command' &&
        group !== 'history' && !(group === 'request' && action === 'show') &&
        !(group === 'role' && ['list', 'show', 'next'].includes(action)) &&
        !(group === 'task' && ['next', 'show'].includes(action)) &&
        !(taskAuthorInput?.operation === 'edit' && Object.keys(taskAuthorInput.changes).every(key => TASK_AUTHOR_NEUTRAL_FIELDS.has(key))),
      validateCapabilityProfiles: !doctorCommand,
    };
    profile = discoverProject(cwd, roleWaitProject ?? flags.project, profileOptions,
      detailOperationContext === undefined ? undefined : { operationContext: detailOperationContext });
    if (group === 'task' && ['comment', 'question-resolve', 'renew'].includes(action)) {
      // Keep source-only capability refusal ahead of task text errors. Ordinary
      // text still fails before opening a writer or changing a cold journal.
      const { inputSchema, service } = TASK_OPERATION_REGISTRY[action];
      for (const option of action === 'renew' ? ['progress', 'evidence', 'next'] : ['text']) {
        const value = action === 'renew' ? flags[option] : required(flags, option);
        if (!value) continue;
        const field = service.inputFields[option];
        const max = inputSchema.properties[option]['x-shift-maxUtf16Units'];
        requireValue(value.trim().length > 0 && value.length <= max,
          'INVALID_INPUT', field + ' must be a nonempty string of at most ' + max + ' characters.', { field });
      }
      if (action === 'renew') {
        required(flags, 'progress');
        required(flags, 'evidence');
        if (Object.hasOwn(flags, 'next')) required(flags, 'next');
      }
    }
    if (taskStartIntentCommand) {
      requireValue(positional.length === 3, 'ARGUMENT_INVALID', 'The command requires the task ID.');
      requireValue(!Object.hasOwn(flags, 'owner-proof'), 'ARGUMENT_INVALID',
        'Prepare an unsigned launch intent separately from an owner-authorized start.');
      requireValue(Object.hasOwn(taskOwnerContext, 'expectedPolicyRevision'),
        'ROLE_POLICY_REVISION_REQUIRED', 'Preparing an intent requires the original observed policy revision.');
      const input = {
        requestId: taskIdentifier(required(flags, 'request-id'), 'request-id'),
        attemptId: identifier(required(flags, 'attempt'), 'attempt'),
        commandRef: required(flags, 'command'),
        expectedRevision: integer(required(flags, 'revision'), 'revision', { min: 1 }),
        assignmentId: identifier(required(flags, 'assignment'), 'assignment'),
        assignmentGeneration: integer(required(flags, 'generation'), 'generation'),
        expectedPolicyRevision: taskOwnerContext.expectedPolicyRevision,
      };
      const id = taskIdentifier(positional[2], 'task ID');
      actor = identity(flags, env);
      requestId = input.requestId;
      requireExecutionBudget(detailOperationContext);
      store = await openStore({
        ...taskStoreOptions(profile), readOnly: true, initialize: false,
        operationContext: detailOperationContext,
      });
      requireExecutionBudget(detailOperationContext);
      const intent = launchIntent({ profile, task: store.getTask(id), actor, ...input,
        operationContext: detailOperationContext });
      requireExecutionBudget(detailOperationContext);
      // This read path precedes request generation, contextFor and all launch admission.
      // The ordinary formatter retains the complete intent inline or in one full detail.
      return finishStoreRead({ ok: true, kind: 'task-launch-intent', intent });
    }
    if (taskListCommand) {
      if (flags['agent-id'] || env.NOMERA_SHIFT_SESSION_ID) actor = identity(flags, env);
      let inventory, cleanupFailed = false;
      try {
        inventory = await readTaskInventory({ ...taskStoreOptions(profile) }, inventoryPage, { all: !!flags.all });
      } catch (error) {
        // The snapshot helper retains a validated result only after its read completed.
        const result = Object.hasOwn(error ?? {}, 'result') ? error.result : undefined;
        if (result?.schema !== 'shift.task-inventory.v1' || result.projectId !== profile.projectId ||
            result.offset !== inventoryPage.offset || !Array.isArray(result.tasks) ||
            (inventoryPage.snapshotId !== undefined && result.snapshotId !== inventoryPage.snapshotId) ||
            !isDeepStrictEqual(result.filter ?? {}, normalizeInventoryFilter(inventoryPage))) throw error;
        inventory = result;
        cleanupFailed = true;
      }
      if (flags.all) requireValue(inventory.tasks.length === inventory.total && inventory.nextOffset === null,
        'INVENTORY_SOURCE_INVALID', 'The complete inventory was not returned.');
      return { output: taskListOutput(inventory, cleanupFailed, flags.compact), exitCode: cleanupFailed ? 1 : 0 };
    }
    if (doctorCommand) {
      requireValue(positional.length === 1, 'ARGUMENT_INVALID', 'doctor does not accept a positional path or action.');
      if (flags['agent-id'] || env.NOMERA_SHIFT_SESSION_ID) actor = identity(flags, env);
      // Diagnostics owns its output bound. The general formatter interprets a
      // `task` field as a task card and would otherwise create a detail record.
      return { output: JSON.stringify(inspectProject(profile, { operationContext: detailOperationContext })) + '\n', exitCode: 0 };
    }
    if (sourceCommand) {
      requireValue(positional.length === 3, 'ARGUMENT_INVALID', 'Use source read PATH, source list DIR, source find PATH --literal TEXT, or source paths DIR --literal TEXT.');
      if (flags['agent-id'] || env.NOMERA_SHIFT_SESSION_ID) actor = identity(flags, env);
      const options = {
        path: positional[2],
        ...(flags.offset !== undefined ? { offset: integer(flags.offset, 'offset') } : {}),
        ...(flags.snapshot !== undefined ? { snapshot: flags.snapshot } : {}),
      };
      if (action === 'paths') {
        const result = findSourcePathsPage(profile, {
          ...options,
          literal: required(flags, 'literal'),
          ...(flags.limit !== undefined ? { limit: integer(flags.limit, 'limit') } : {}),
        }, { operationContext: detailOperationContext });
        // Recursive lookup preserves complete DIR-relative paths and match-index continuation.
        return { output: JSON.stringify(result) + '\n', exitCode: 0 };
      }
      if (action === 'find') {
        const result = findSourcePage(profile, {
          ...options,
          literal: required(flags, 'literal'),
          ...(flags.sha256 !== undefined ? { sha256: flags.sha256 } : {}),
          ...(flags.limit !== undefined ? { limit: integer(flags.limit, 'limit') } : {}),
        }, { operationContext: detailOperationContext });
        // Search owns its complete spans, continuation and JSON byte budget.
        return { output: JSON.stringify(result) + '\n', exitCode: 0 };
      }
      if (action === 'list') {
        const result = listSourcePage(profile, {
          ...options,
          ...(flags.limit !== undefined ? { limit: integer(flags.limit, 'limit') } : {}),
          ...(flags['count-before'] !== undefined ? { countBefore: flags['count-before'] } : {}),
          ...(flags['count-extensions'] !== undefined ? { countExtensions: flags['count-extensions'].split(',') } : {}),
        }, { operationContext: detailOperationContext });
        // The list API preserves full names and owns its complete JSON budget.
        return { output: JSON.stringify(result) + '\n', exitCode: 0 };
      }
      return finishOutput(readSourcePage(profile, {
        ...options,
        ...(flags.line !== undefined ? { line: integer(flags.line, 'line', { min: 1 }) } : {}),
        ...(flags.sha256 !== undefined ? { sha256: flags.sha256 } : {}),
      }, { operationContext: detailOperationContext }));
    }
    if (outboxCommand) {
      actor = identity(flags, env);
      if (action === 'send') {
        requireValue(positional.length === 2, 'ARGUMENT_INVALID', 'outbox send does not accept a positional path or ID.');
        requestId = identifier(required(flags, 'request-id'), 'request-id');
        return finishOutput(sendOutbox(profile, { title: required(flags, 'title'), text: required(flags, 'text') }, { actor, requestId, operationContext: detailOperationContext }));
      }
      if (action === 'list') {
        requireValue(positional.length === 2, 'ARGUMENT_INVALID', 'outbox list does not accept a positional path.');
        return finishOutput(listOutbox(profile, { ...(flags.after !== undefined ? { after: flags.after } : {}),
          ...(flags.limit !== undefined ? { limit: integer(flags.limit, 'limit', { min: 1, max: 100 }) } : {}) }, { actor, operationContext: detailOperationContext }));
      }
      requireValue(positional.length === 3, 'ARGUMENT_INVALID', 'Use outbox show MESSAGE_ID.');
      return finishOutput(showOutbox(profile, positional[2], { maxOutputBytes: MAX_OUTPUT_BYTES,
        ...(flags.offset !== undefined ? { offset: integer(flags.offset, 'offset') } : {}),
        ...(flags.sha256 !== undefined ? { sha256: flags.sha256 } : {}), ...(flags.snapshot !== undefined ? { snapshot: flags.snapshot } : {}) }, { actor, operationContext: detailOperationContext }));
    }
    if (group === 'deployment') {
      requireValue(positional.length === (action === 'list' ? 2 : 3), 'ARGUMENT_INVALID',
        action === 'list' ? 'deployment list takes no ID.' : 'Select one configured deployment ID.');
      const result = action === 'list' ? listDeployments(profile)
        : action === 'show' ? showDeployment(profile, positional[2], { operationContext: detailOperationContext })
          : verifyDeployment(profile, positional[2], { compareSource: action === 'compare', operationContext: detailOperationContext });
      return finishOutput(result, result.ok ? 0 : 1);
    }
    if (group === 'command') {
      requireValue(positional.length === 3, 'ARGUMENT_INVALID', 'Use command check REF with one approved project command.');
      const result = checkProjectCommand(profile, positional[2],
        { operationContext: detailOperationContext, ...(flags.resource !== undefined ? { resourceId: flags.resource } : {}) });
      const output = JSON.stringify(result) + '\n';
      requireValue(Buffer.byteLength(output) <= MAX_OUTPUT_BYTES, 'COMMAND_RESULT_TOO_LARGE',
        'The command check could not preserve its complete bounded scope summary.');
      return { output, exitCode: 0 };
    }
    if (group === 'details') {
      requireValue(positional.length === 3, 'ARGUMENT_INVALID', 'Use details show REF.');
      const offset = flags.offset !== undefined ? integer(flags.offset, 'offset') : 0;
      let page;
      try {
        page = readDetailPage(profile, positional[2], { maxOutputBytes: MAX_OUTPUT_BYTES,
          operationContext: detailOperationContext, offset });
      } catch (error) {
        // Only the native reader's completed page can accompany its close failure.
        const observed = error instanceof Error
          ? Object.getOwnPropertyDescriptor(error, 'result')?.value : undefined;
        const count = typeof observed?.chunk === 'string' && observed.chunk.length <= MAX_OUTPUT_BYTES
          ? Buffer.byteLength(observed.chunk, 'utf8') : -1;
        const end = offset + count;
        if (observed?.ok !== true || observed.kind !== 'detail-page' ||
            observed.detail !== positional[2] || observed.offset !== offset ||
            !Number.isSafeInteger(observed.totalBytes) || observed.totalBytes < end ||
            count < 0 || count > MAX_OUTPUT_BYTES || (count === 0 && offset !== observed.totalBytes) ||
            observed.nextOffset !== (end < observed.totalBytes ? end : null)) throw error;
        const failure = { ok: false, requestId, error: { ...userError(error), phase: 'close' } };
        const encode = chunk => JSON.stringify({ ...failure, result: {
          ok: true, kind: 'detail-page', detail: positional[2], offset,
          nextOffset: offset + Buffer.byteLength(chunk, 'utf8') < observed.totalBytes
            ? offset + Buffer.byteLength(chunk, 'utf8') : null,
          totalBytes: observed.totalBytes, chunk,
        } }) + '\n';
        let output = encode(observed.chunk);
        if (Buffer.byteLength(output, 'utf8') > MAX_OUTPUT_BYTES) {
          // Pure projection only: do not publish a new detail after close/expiry.
          // Test the full candidate first because EOF replaces the offset with null.
          const points = Array.from(observed.chunk);
          if (Buffer.byteLength(encode(''), 'utf8') > MAX_OUTPUT_BYTES) throw error;
          let lower = 0, upper = points.length - 1;
          while (lower < upper) {
            const middle = Math.ceil((lower + upper) / 2);
            if (Buffer.byteLength(encode(points.slice(0, middle).join('')), 'utf8') <= MAX_OUTPUT_BYTES)
              lower = middle;
            else upper = middle - 1;
          }
          output = encode(points.slice(0, lower).join(''));
        }
        return { output, exitCode: 1 };
      }
      return finishOutput(page);
    }
    const profileRoleRegistry = profile.roles || [];
    let roleRegistry = profileRoleRegistry;
    if (group === 'role') {
      requireValue(positional.length === (action === 'show' ? 3 : 2), 'ARGUMENT_INVALID',
        action === 'show' ? 'Use role show ROLE.' : 'This role command does not accept a positional role or task ID.');
      if (action !== 'join' && roleRegistry.length === 0 && profile.storage?.adapter !== 'sqlite') {
        requireValue(action !== 'show', 'ROLE_NOT_CONFIGURED', 'No role registry is configured for this project.',
          { policyRevision: null });
        return finishOutput({ ok: true, kind: action === 'list' ? 'role-list' : 'role-next', configured: false,
          ...(action === 'list' ? { policyRevision: null } : {}),
          roles: [], task: null, shown: 0, omitted: 0, nextOffset: null,
          reason: 'No role registry is configured; task coverage was not inspected.' });
      }
    }
    const mutation = (group === 'task' && MUTATIONS.has(action)) || (group === 'role' && action === 'join');
    if (mutation || action === 'verify') {
      actor = identity(flags, env);
      if (!requestId) {
        requestId = randomUUID();
        mutationOptions.outcomeContext = { priorDispatch: 'none' };
      }
    } else if (flags['agent-id'] || env.NOMERA_SHIFT_SESSION_ID) actor = identity(flags, env);
    if (group === 'task' && MUTATIONS.has(action) && !taskAuthorCommand && action !== 'release') {
      const recovery = { requestId, taskId: action === 'create' ? flags.id : positional[2] };
      // Native create generates vt-UUID only when id is absent. Reserve its
      // size without adding an id to the original input or returning this value.
      const reserve = action === 'create' && flags.id === undefined
        ? { ...recovery, taskId: 'vt-' + '0'.repeat(36) } : recovery;
      if (!taskRecoveryFits(reserve)) return taskAuthorControlRefusal(recovery);
    }
    // Malformed question operands must not switch a closed SQLite database to WAL.
    if (group === 'task' && ['question-read', 'question-resolve'].includes(action)) {
      requireValue(positional.length === 4, 'ARGUMENT_INVALID', 'The command requires the task ID and question ID.');
      taskIdentifier(positional[2], 'task ID');
      taskIdentifier(positional[3], 'question ID');
    }
    const taskStartInput = taskStartCommand ? {
      commandRef: required(flags, 'command'),
      attemptId: identifier(required(flags, 'attempt'), 'attempt'),
    } : undefined;
    if (taskStartCommand) {
      requireValue(positional.length === 3, 'ARGUMENT_INVALID', 'The command requires the task ID.');
      taskIdentifier(positional[2], 'task ID');
    }
    // A malformed task operation must not switch a closed SQLite database to WAL.
    const assigned = group === 'task' && ['transfer', 'reassign', 'finish', 'review', 'bind-resource'].includes(action)
      ? assignedTaskInput(action, positional, flags) : undefined;
    const createOptions = command === 'task create' ? taskCreateOptions(positional, flags) : undefined;
    // Reject a malformed priority before opening the SQLite writer.
    const createPriority = createOptions && flags.priority !== undefined
      ? integer(flags.priority, 'priority', { min: 0, max: 4 }) : undefined;
    // Reject malformed creation IDs before acquiring a mutable Store.
    if (createOptions && flags.id !== undefined) taskIdentifier(flags.id, 'task ID');
    const createDependencies = createOptions && flags['depends-on'] !== undefined
      ? flags['depends-on'].split(',').map((id) => taskIdentifier(id, 'dependency ID')) : undefined;
    // Keep established caller, identity and text refusals ahead of ordinary task fences.
    if (group === 'task' && ['claim', 'renew', 'author-accept', 'comment'].includes(action)) {
      requireValue(positional.length === 3, 'ARGUMENT_INVALID', 'The command requires the task ID.');
      taskIdentifier(positional[2], 'task ID');
    }
    let authorDecision;
    if (command === 'task author-accept') {
      const fields = TASK_OPERATION_REGISTRY[action].inputSchema.properties;
      const decision = required(flags, 'decision');
      const evidence = required(flags, 'evidence');
      requireValue(fields.decision.enum.includes(decision), 'INVALID_INPUT', 'decision must be accepted or rejected.', {});
      requireValue(evidence.trim().length > 0 && evidence.length <= fields.evidence.maxLength,
        'INVALID_INPUT', 'evidence must be a nonempty string of at most ' + fields.evidence.maxLength + ' characters.',
        { field: 'evidence' });
      authorDecision = { decision, evidence };
    }
    // Omitted coordinates still come from the original receipt or current task.
    // Question arity refusals keep their existing validation path.
    let observedFences = group === 'task' && ['create', 'claim', 'renew', 'comment', 'start',
      'question-read', 'question-resolve', 'author-accept'].includes(action) &&
      (action === 'create' || positional.length ===
        (['question-read', 'question-resolve'].includes(action) ? 4 : 3))
      ? explicitTaskFences(flags) : undefined;
    // Keep malformed creation fields out of a mutable Store after the existing CLI checks.
    if (createOptions) {
      const max = TASK_OPERATION_REGISTRY.create.inputSchema.properties.title['x-shift-maxUtf16Units'];
      requireValue(createOptions.title.trim().length > 0 && createOptions.title.length <= max,
        'INVALID_INPUT', 'title must be a nonempty string of at most ' + max + ' characters.', { field: 'title' });
      const { inputSchema, service } = TASK_OPERATION_REGISTRY.create;
      for (const option of ['source', 'next']) {
        const value = flags[option];
        if (value === undefined) continue;
        const max = inputSchema.properties[option]['x-shift-maxUtf16Units'];
        const field = service.inputFields[option];
        requireValue(value.length <= max, 'INVALID_INPUT',
          field + ' must be a string of at most ' + max + ' characters.', { field });
      }
      if (flags.resource !== undefined) requireValue(isResourceId(flags.resource),
        'INVALID_INPUT', 'resource must be null or one portable operation ID of 1–128 characters.', {});
      if (flags.role !== undefined) requireValue(isRoleId(flags.role), 'INVALID_INPUT',
        'role must be a nonempty string of at most 200 characters without surrounding whitespace.', { field: 'role' });
      if (createDependencies !== undefined) requireValue(new Set(createDependencies).size === createDependencies.length,
        'INVALID_INPUT', 'dependencies must be a list of distinct task IDs.', {});
    }
    const preparationRoles = new Set(profile.policy?.preparationClaimRoleIds || []);
    const storeOptions = {
      ...taskStoreOptions(profile),
      ...((taskVerificationCommand || taskStartCommand || roleNextContextCommand ||
          (group === 'task' && ['finish', 'comment', 'claim', 'transfer',
            'question-read', 'question-resolve', 'author-accept', 'create', 'review', 'renew', 'bind-resource',
            'reassign', 'release'].includes(action)) ||
          (group === 'role' && ['join', 'list', 'show'].includes(action)))
        ? { operationContext: detailOperationContext } : {}),
      // Verify publishes a separate evidence file, not a Store mutation.
      ...(taskVerificationCommand ? { readOnly: true } : {}),
      roles: profileRoleRegistry,
      rolePolicies: Object.fromEntries((profile.roles || []).map((role) => [role.id, { capacity: role.capacity, criticality: role.criticality, scope: role.scope, resource: role.resource,
        ...(role.leaseMs === undefined ? {} : { leaseMs: role.leaseMs }) }])),
      authorize: argument => {
        const { action: operation, actor: acting, task: currentTask, input } = argument;
        // The hook reads the policy within the Store's current mutation view.
        let admissionRoles = roleRegistry;
        if ((operation === 'prepare_claim' || (operation === 'claim' && group === 'task')) &&
            typeof currentTask?.role === 'string') {
          const selected = store.getRolePolicy({ roleIds: [currentTask.role] });
          if (selected.header !== null) admissionRoles = selected.roles;
        }
        // Store replay precedes this callback; these checks apply only to fresh requests.
        // Role join can continue owned legacy work. A direct claim must not treat
        // a missing catalogue entry as unlimited capacity for a new assignment.
        if (operation === 'claim' && group === 'task' && admissionRoles.length > 0 && currentTask.role !== null) {
          requireValue(admissionRoles.some((role) => role.id === currentTask.role),
            'ROLE_NOT_FOUND', "The task's role is not in the project registry.");
        }
        if (operation === 'create') return authorizeTaskOperation(profile,
          { action: operation, actor: acting, task: currentTask, input });
        if (operation === 'prepare_claim') return preparationRoles.has(currentTask?.role) &&
          admissionRoles.some((role) => role.id === currentTask.role &&
            (role.scope !== 'resource' || role.resource === currentTask.resource));
        if (operation === 'launch') return profile.runner?.adapter === 'local' &&
          profile.runner.commands?.[input.reservation?.commandRef] === input.reservation?.commandDigest;
        if (operation === 'finish' || operation === 'technical_review')
          return authorizeTaskOperation(profile, argument);
        if (operation === 'author_acceptance')
          return authorizeTaskOperation(profile, { action: operation, actor: acting });
        if (operation === 'takeover' || operation === 'reassign' ||
            operation === 'edit' || operation === 'cancel' || operation === 'reopen')
          return authorizeTaskOperation(profile, argument);
        if (operation === 'wait_release') return profile.policy?.allowWaitRelease === true;
        return true;
      },
      verifyEvidence: (argument) => validateTaskVerification(profile, argument,
        { operationContext: detailOperationContext }),
      inspectReviewEvidence: (argument) => inspectTaskReviewEvidence(profile, argument),
      verifyInspection: (argument) => inspectedResultValidator(trustedInspection)(argument),
      verifyLaunch: ({ reservation }) => Boolean(trustedLaunch && isDeepStrictEqual(trustedLaunch, reservation)),
    };
    if (taskAuthorCommand) return runTaskAuthorOperation(profile, taskAuthorInput, actor, {
      operationContext: detailOperationContext, openStore, storeOptions,
    });
    if (requestPageCommand) return readRequestReceiptPage(profile, requestPageInput, {
      operationContext: detailOperationContext, openStore, storeOptions,
    });
    // Reject release syntax before opening a mutable SQLite store.
    let releaseRequest;
    if (group === 'task' && action === 'release') {
      requireValue(positional.length === 3, 'ARGUMENT_INVALID', 'Use task release with one task ID.');
      const releaseText = (value, name, max = 10000) => {
        requireValue(typeof value === 'string' && value.trim().length > 0 && value.length <= max,
          'ARGUMENT_INVALID', name + ' must be a nonblank string of at most ' + max + ' UTF-16 units.');
        return value;
      };
      const taskId = releaseText(positional[2], 'task ID', 200);
      const input = {
        reason: releaseText(required(flags, 'reason'), 'reason'),
        nextAction: releaseText(required(flags, 'next'), 'next'),
        ...(flags.evidence === undefined ? {} : { evidence: releaseText(required(flags, 'evidence'), 'evidence') }),
      };
      const context = { actor, requestId, ...taskOwnerContext,
        expectedRevision: integer(required(flags, 'revision'), 'revision', { min: 1 }),
        assignmentId: releaseText(required(flags, 'assignment'), 'assignment ID', 200),
        ...(flags.generation === undefined ? {} : { assignmentGeneration: integer(flags.generation, 'generation') }),
      };
      // Release uses explicit fences. Never replace a historical operand with today's task state.
      releaseRequest = { taskId, input, context };
    }
    if (group === 'role' && action === 'join') requireExecutionBudget(detailOperationContext);
    if (group === 'task' && action === 'wait') {
      identifier(required(flags, 'run'), 'run ID');
      const next = required(flags, 'next');
      const { inputSchema, service } = TASK_OPERATION_REGISTRY.wait;
      const field = service.inputFields.next;
      const max = inputSchema.properties.next['x-shift-maxUtf16Units'];
      requireValue(next.trim().length > 0 && next.length <= max,
        'INVALID_INPUT', field + ' must be a nonempty string of at most ' + max + ' characters.', { field });
      observedFences = explicitTaskFences(flags);
    }
    if (group === 'task' && action === 'resume') {
      requireValue(positional.length === 3, 'ARGUMENT_INVALID', 'The command requires the task ID.');
      taskIdentifier(positional[2], 'task ID');
      observedFences = explicitTaskFences(flags);
    }
    if (taskVerificationCommand)
      requireValue(positional.length === 3, 'ARGUMENT_INVALID', 'The command requires the task ID.');
    if (group === 'task' && action === 'show') {
      requireValue(positional.length === 3, 'ARGUMENT_INVALID', 'The command requires the task ID.');
    }
    if (group === 'request' && action === 'show') {
      requireValue(positional.length === 3, 'ARGUMENT_INVALID', 'Use request show REQUEST_ID.');
    }
    if (group === 'history') {
      requireValue(positional.length === 1, 'ARGUMENT_INVALID', 'history does not accept positional arguments.');
    }
    if (!(group === 'role' && action !== 'join')) store = await openStore({
      ...storeOptions,
      ...(taskLifecycleCommand ? { operationContext: detailOperationContext } : {}),
      // Reading a cold SQLite authority must not change its journal mode.
      ...(['task show', 'task next', 'history', 'request show'].includes(command) ? { readOnly: true } : {}),
      // Ordinary task commands use the already initialized authority. Only
      // the explicit project init command may create its coordination file.
      initialize: false,
    });
    if (store && (mutationErrorBinding || group === 'request')) {
      requireExecutionBudget(detailOperationContext);
      ({ StoreError } = await import('./store.mjs'));
      requireExecutionBudget(detailOperationContext);
    }
    if (releaseRequest) {
      const { taskId, input, context } = releaseRequest;
      trustedInspection = await inspectFinalRelease(profile, store, taskId, context, inspect, detailOperationContext);
      requireExecutionBudget(detailOperationContext);
      if (trustedInspection) mutationOptions.releaseInspection = trustedInspection;
      return mutationOutput(dispatchMutation(() => store.releaseTask(taskId, input, context, mutationOptions)), {},
        { operation: 'release', taskId });
    }
    if (group === 'role' && action === 'join') {
      const request = { requestId, ...roleJoinOwnerContext,
        ...(flags.revision === undefined ? {} : { expectedRevision: integer(flags.revision, 'revision', { min: 1 }) }),
        ...(flags.assignment === undefined ? {} : { assignmentId: taskIdentifier(flags.assignment, 'assignment') }),
        ...(flags.generation === undefined ? {} : { assignmentGeneration: integer(flags.generation, 'generation') }),
      };
      const joined = joinRole(store, profile, request, actor, { operationContext: detailOperationContext,
        ...(mutationOptions.outcomeContext ? { outcomeContext: mutationOptions.outcomeContext } : {}),
        onReplayMatch, beforeDispatch: ({ taskId }) => {
          requireValue(taskRecoveryFits({ requestId, taskId }), 'OUTPUT_ID_BUDGET_EXCEEDED',
            'The selected task/request identities cannot fit the required recovery reply.');
          mutationDispatched = true;
        } });
      return joined.value ? finishOutput(joined.value) : mutationOutput(joined.outcome, joined.presentation, { operation: 'role-join' });
    }
    if (group === 'role') {
      if (action === 'list' && flags.snapshot !== undefined) requireValue(
        typeof flags.snapshot === 'string' && /^[0-9a-f]{64}$/i.test(flags.snapshot),
        'ARGUMENT_INVALID', 'snapshot must be a complete SHA-256 token.');
      const selectedRole = action === 'show' ? positional[2]
        : flags.role !== undefined ? flags.role : null;
      if (selectedRole !== null) requireValue(isRoleId(selectedRole), 'ARGUMENT_INVALID',
        'role ID must be a nonempty string of at most 200 characters without surrounding whitespace.');
      // Coverage pages use metadata; only next needs full candidate/own task evidence.
      const includeCandidates = action === 'next';
      const filters = { ...(includeCandidates && actor ? { actor, includeExpired: true } : {}),
        ...(includeCandidates ? { continuationInput: roleJoinClaimInput() } : {}),
        ...(profile.storage?.adapter === 'sqlite' ? { useEffectiveRoleIds: includeCandidates } : {}) };
      const waitProfile = roleWaitMs === undefined ? null : structuredClone(profile);
      const wait = roleWaitMs === undefined ? null : createRoleWait(roleWaitMs, roleWait, operationContext === undefined);
      // An owned wait may expire during its final refresh. Keep the last completed
      // observation; supplied deadlines and cleanup failures still remain errors.
      const ownedWaitExpired = error => operationContext === undefined &&
        error?.code === 'RUN_DEADLINE_EXCEEDED' && error.cleanupError === undefined &&
        remainingExecutionMs(detailOperationContext) === 0;
      const candidateRoleIds = !includeCandidates ? []
        : profile.storage?.adapter === 'sqlite' && profileRoleRegistry.length > 1000
          ? undefined : profileRoleRegistry.map((role) => role.id);
      const completedRoleContext = error => {
        const known = Object.hasOwn(error ?? {}, 'result') ? error.result : undefined;
        return Array.isArray(known?.tasks) && known.tasks.every(task => task?.projectId === profile.projectId) &&
          Array.isArray(known.candidates) && typeof known.observedAt === 'string' &&
          Number.isFinite(Date.parse(known.observedAt)) && Array.isArray(known.rolePolicy?.roles) &&
          (known.rolePolicy.header === null ||
            (known.rolePolicy.header && Number.isSafeInteger(known.rolePolicy.header.revision) &&
              known.rolePolicy.header.revision > 0)) ? known : undefined;
      };
      let roleContext, roleCleanupError, nextReadFailure;
      try {
        roleContext = await readRoleContext(storeOptions, candidateRoleIds, filters);
      } catch (error) {
        const known = completedRoleContext(error);
        if (known) {
          roleContext = known;
          roleCleanupError = { code: 'STORE_CLOSE_FAILED',
            message: 'Role coverage was read, but the local store could not close cleanly.' };
          if (action === 'next') nextReadFailure = { error: roleCleanupError, cleanupFailed: true };
        } else {
          if (action === 'next' && error?.cleanupError !== undefined) {
            return failureOutput({ ok: false, requestId: null, requestRecorded: false,
              cleanupFailed: true, error: userError(error) });
          }
          if (profileRoleRegistry.length !== 0 || error.code !== 'NOT_INITIALIZED') throw error;
          requireValue(action !== 'show', 'ROLE_NOT_CONFIGURED',
            'No role registry is configured for this project.', { policyRevision: null });
          return finishOutput({ ok: true, kind: action === 'list' ? 'role-list' : 'role-next', configured: false,
            ...(action === 'list' ? { policyRevision: null } : {}),
            roles: [], task: null, shown: 0, omitted: 0, nextOffset: null,
            reason: 'No role registry is configured; task coverage was not inspected.' });
        }
      }
      const finishRoleNext = (observation, exitCode = 0, options = {}) => {
        const value = nextReadFailure ? { ...observation, ok: false,
          requestId: null, requestRecorded: false, ...nextReadFailure } : observation;
        if (nextReadFailure && value.task === null) {
          // Generic error compaction does not preserve an empty role observation.
          const output = JSON.stringify(value) + '\n';
          if (Buffer.byteLength(output, 'utf8') <= MAX_OUTPUT_BYTES) return { output, exitCode: 1 };
          return roleNextPresentationFailure(value);
        }
        if (nextReadFailure && value.task) {
          // Size the failed observation before its sole real publication. A pair
          // of escaped IDs can exceed the formatter's essential recovery frame.
          try {
            formatTaskReceipt(value, { actorId: actor?.sessionUuid,
              includeAcceptance: options.includeAcceptance ?? false,
              writeDetail: () => 'details:00000000-0000-0000-0000-000000000000' });
          } catch (error) {
            if (error?.code !== 'OUTPUT_ID_BUDGET_EXCEEDED') throw error;
            return roleNextPresentationFailure(value, error);
          }
        }
        try { return finishOutput(value, nextReadFailure ? 1 : exitCode, options); }
        catch (error) {
          if (!isExecutionControlError(error)) throw error;
          return roleNextPresentationFailure(value, error);
        }
      };
      const policyRevision = roleContext.rolePolicy?.header?.revision ?? null;
      roleRegistry = roleContext.rolePolicy?.header != null
        ? roleContext.rolePolicy.roles : profileRoleRegistry;
      if (roleRegistry.length === 0) {
        requireValue(action !== 'show', 'ROLE_NOT_CONFIGURED',
          'No role registry is configured for this project.', { policyRevision });
        return (action === 'next' ? finishRoleNext : finishOutput)({ ok: roleCleanupError === undefined,
          kind: action === 'list' ? 'role-list' : 'role-next', configured: false,
          ...(nextReadFailure ? { observedAt: roleContext.observedAt } : {}),
          ...(roleCleanupError === undefined ? {} : { cleanupFailed: true, error: roleCleanupError }),
          ...(action === 'list' ? { policyRevision } : {}),
          roles: [], task: null, shown: 0, omitted: 0, nextOffset: null,
          reason: 'No roles are configured in the effective catalogue.' }, roleCleanupError ? 1 : 0);
      }
      if (selectedRole !== null && action !== 'show') requireValue(roleRegistry.some((role) => role.id === selectedRole),
        'ROLE_NOT_FOUND', 'The requested role is not in the project registry.');
      let roleOptions = { now: Date.parse(roleContext.observedAt), ...(actor ? { actor } : {}) };
      if (action === 'list' || action === 'show') {
        let snapshot;
        if (action === 'list') {
          const { canonicalJSON } = await import('./store.mjs');
          snapshot = durableRoleSnapshot({ projectId: profile.projectId, policyRevision,
            roles: roleRegistry, tasks: roleContext.tasks }, 'list', canonicalJSON);
          requireValue(flags.snapshot === undefined || flags.snapshot.toLowerCase() === snapshot,
            'ROLES_SNAPSHOT_MISMATCH', 'The role catalogue or durable task state changed; restart from the first page.');
        }
        let rows = summarizeRoles(roleContext.tasks, roleRegistry, roleOptions);
        if (action === 'show') {
          const row = rows.find((item) => item.id === selectedRole);
          requireValue(row, 'ROLE_NOT_FOUND', 'The requested role has no configured or observed task coverage.');
          const definition = roleRegistry.find((item) => item.id === selectedRole);
          // Keep short guidance ahead of the potentially large retained task backlog.
          rows = [{ ...(definition ? { description: definition.description, instructions: definition.instructions } : {}), ...row }];
        }
        return finishOutput(roleCoveragePage(rows, { observedAt: roleContext.observedAt, policyRevision, snapshot,
          offset: flags.offset === undefined ? 0 : integer(flags.offset, 'offset'),
          limit: flags.limit === undefined ? 10 : integer(flags.limit, 'limit', { min: 1, max: 100 }),
          kind: action === 'show' ? 'role-show' : 'role-list',
          writeDetail: detailWriter(profile, { operationContext: detailOperationContext }),
          cleanupError: roleCleanupError }), roleCleanupError ? 1 : 0);
      }
      let recommendation = recommendRoleTask(roleContext.tasks, roleRegistry, {
        ...roleOptions, candidates: roleContext.candidates, continuationAdmission: roleContext.continuationAdmission,
        ...(selectedRole === null ? {} : { allowedRoleIds: [selectedRole] }),
      });
      while (wait && !nextReadFailure && recommendation === null && await wait.pause(detailOperationContext)) {
        let currentProfile;
        try {
          currentProfile = discoverProject(cwd, roleWaitProject, profileOptions,
            detailOperationContext === undefined ? undefined : { operationContext: detailOperationContext });
        } catch (error) {
          if (ownedWaitExpired(error)) break;
          if (detailOperationContext !== undefined && isExecutionControlError(error)) throw error;
          fail('ROLE_WAIT_PROFILE_CHANGED', 'The selected project profile changed or became unavailable while waiting.');
        }
        requireValue(isDeepStrictEqual(waitProfile, currentProfile), 'ROLE_WAIT_PROFILE_CHANGED',
          'The selected project profile changed or became unavailable while waiting.');
        if (!wait.beginObservation()) break;
        try {
          roleContext = await readRoleContext(storeOptions, candidateRoleIds, filters);
        } catch (error) {
          const known = completedRoleContext(error);
          if (known) {
            roleContext = known;
            nextReadFailure = { cleanupFailed: true, error: { code: 'STORE_CLOSE_FAILED',
              message: 'Role coverage was read, but the local store could not close cleanly.' } };
          } else {
            if (ownedWaitExpired(error)) break;
            if (error?.cleanupError === undefined) throw error;
            nextReadFailure = { error: userError(error), cleanupFailed: true };
            // The failed assignment left the previous completed context intact.
            break;
          }
        }
        roleRegistry = roleContext.rolePolicy?.header != null
          ? roleContext.rolePolicy.roles : profileRoleRegistry;
        if (roleRegistry.length === 0) {
          return finishRoleNext({ ok: true, kind: 'role-next', configured: false,
            ...(nextReadFailure ? { observedAt: roleContext.observedAt } : {}),
            roles: [], task: null, shown: 0, omitted: 0, nextOffset: null,
            reason: 'No roles are configured in the effective catalogue.' });
        }
        roleOptions = { now: Date.parse(roleContext.observedAt), ...(actor ? { actor } : {}) };
        recommendation = recommendRoleTask(roleContext.tasks, roleRegistry, {
          ...roleOptions, candidates: roleContext.candidates, continuationAdmission: roleContext.continuationAdmission,
          ...(selectedRole === null ? {} : { allowedRoleIds: [selectedRole] }),
        });
      }
      if (!recommendation) return finishRoleNext({ ok: true, kind: 'role-next', configured: true,
        task: null, observedAt: roleContext.observedAt, requestId: null,
        requestRecorded: false, reason: 'No role has eligible work under the current coverage, resource and assignment policy.',
        next: 'Use role list to inspect coverage. Unknown sources do not imply vacancy.' });
      if (action === 'next') {
        const coverage = summarizeRoles(roleContext.tasks, roleRegistry, roleOptions)
          .find((role) => role.id === recommendation.roleId);
        const observation = { ok: true, kind: 'role-next', asOf: roleContext.observedAt,
          roleContext: { criticality: coverage?.criticality ?? null, scope: coverage?.scope ?? null,
            ...(coverage?.confirmationIntervalMs === undefined ? {} : {
              confirmationIntervalMs: coverage.confirmationIntervalMs,
              ...assignmentConfirmationTimes(recommendation.task.assignment, coverage.confirmationIntervalMs),
            }),
            coverage: { source: 'shift_assignments', status: coverage?.status ?? 'unknown' } },
          task: { ...recommendation.task, selectionReason: { action: recommendation.action,
            roleId: recommendation.roleId, reason: recommendation.reason } } };
        return finishRoleNext(observation, 0, { includeAcceptance: true });
      }
    }
    if (group === 'request') {
      requireValue(positional.length === 3, 'ARGUMENT_INVALID', 'Use request show REQUEST_ID.');
      requestId = taskIdentifier(positional[2], 'request ID');
      let receipt;
      try { receipt = store.getRequest(requestId); }
      catch (error) {
        // Read-only status proves this recorded commit, not a new intent match.
        historicalLookupFailure = { error, journal: projectCommittedRequest(error,
          { requestId, projectId: profile.projectId }, StoreError) };
        throw error;
      }
      requireValue(receipt, 'REQUEST_NOT_FOUND', 'No committed request with this ID was found. This does not authorize restarting an external operation.');
      // The lookup creates no mutation; retain the historical result already read.
      historicalReceipt = receipt;
      committedResult = receipt.result;
      return finishOutput({ ok: true, kind: 'committed-request', asOf: receipt.at, ...receipt.result });
    }
    if (group === 'history') {
      requireValue(positional.length === 1, 'ARGUMENT_INVALID', 'history does not accept positional arguments.');
      const history = store.events({
        ...(flags.task !== undefined ? { taskId: taskIdentifier(flags.task, 'task ID') } : {}),
        ...(flags['after-seq'] !== undefined ? { afterSeq: integer(flags['after-seq'], 'after-seq') } : {}),
        limit: flags.limit !== undefined ? integer(flags.limit, 'limit', { min: 1, max: 1000 }) : 20,
      });
      return finishStoreRead({ ok: true, kind: 'history', count: history.items.length, ...history });
    }
    if (action === 'create') {
      const { title, description, hasArtifact, manualCriterion } = createOptions;
      const { context, previous, replay } = contextFor(store, action, null, flags, actor, requestId, null, observedFences,
        { projectId: profile.projectId, priorDispatch: mutationOptions.outcomeContext?.priorDispatch, ownerContext: taskOwnerContext });
      let criterion;
      if (flags.deployment) {
        let prior = previous?.operation === 'create' ? previous.request?.input?.acceptance?.criterion : null;
        if (replay) {
          requireValue(replay.fingerprint.operation === 'create', 'REQUEST_ID_CONFLICT',
            'The request ID is already bound to another operation.');
          const details = replay.event?.details ?? {};
          if (!Object.hasOwn(details, 'requestDeploymentPins')) {
            requireReplayOperands(replay, 'deployment binding pins');
          }
          const pins = details.requestDeploymentPins;
          requireValue(pins !== null, 'REQUEST_ID_CONFLICT',
            'The original request has no compatible deployment binding.');
          if (!pins || typeof pins !== 'object' || Array.isArray(pins) ||
              !pins.expectedBinding || typeof pins.expectedBinding !== 'object' || Array.isArray(pins.expectedBinding) ||
              !/^[0-9a-f]{64}$/.test(pins.manifestSha256) || !/^[0-9a-f]{64}$/.test(pins.bindingSha256)) {
            requireReplayOperands(replay, 'deployment binding pins');
          }
          prior = { type: 'deployment-manifest', expectedBinding: pins.expectedBinding,
            manifestSha256: pins.manifestSha256, bindingSha256: pins.bindingSha256 };
        }
        // Reconstruct every explicit CLI input, but retain only the original
        // derived pins. The existing canonical digest still compares all operands.
        criterion = prior?.type === 'deployment-manifest'
          ? { ...structuredClone(prior), deploymentId: flags.deployment, description }
          : createDeploymentCriterion(profile, flags.deployment, description,
            { operationContext: detailOperationContext });
      } else criterion = hasArtifact
        ? { type: 'sha256', artifact: flags.artifact, expectedSha256: flags.sha256.toLowerCase(), description }
        : manualCriterion;
      const input = {
        title, acceptance: { criterion, requiresAuthorAcceptance: Boolean(flags['requires-author-acceptance']) },
        ...optionalValues(flags, { id: 'id', role: 'role', resource: 'resource', source: 'source', next: 'nextAction' }),
      };
      if (flags.priority !== undefined) input.priority = createPriority;
      if (createDependencies !== undefined) input.dependencies = createDependencies;
      const matched = replay ? matchTaskReplay(replay, 'create', null, [input], context,
        { allowOmittedGeneration: flags.generation === undefined, onReplayMatch }) : { input, context };
      return mutationOutput(dispatchMutation(() => store.createTask(matched.input, matched.context, mutationOptions)), {},
        { operation: 'create', taskId: input.id });
    }
    if (action === 'next') {
      const filters = optionalValues(flags, { role: 'role', resource: 'resource', skip: 'skip' });
      const advice = actor ? store.nextTask({ ...filters, actor, personal: true, includeExpired: true,
        focusTaskIds: profile.policy?.focusTaskIds }) : (store.directives ? store.nextTask(filters, true) : { task: store.nextTask(filters) });
      return finishStoreRead({ ok: true, ...advice, ...(!advice.task &&
        { reason: 'No eligible task matches the filters and assignment policy.' }) }, { includeAcceptance: true });
    }
    if (assigned && (action === 'transfer' || action === 'reassign')) {
      const { id, input, fences } = assigned;
      // contextFor already fills missing assignment and generation on fresh requests.
      const readTask = () => fences.explicitRevision === undefined ? store.getTask(id) : null;
      const { context } = contextFor(store, action, id, flags, actor, requestId, readTask, fences,
        { projectId: profile.projectId, priorDispatch: mutationOptions.outcomeContext?.priorDispatch, ownerContext: taskOwnerContext });
      return mutationOutput(dispatchMutation(() => action === 'reassign'
        ? store.reassignTask(id, input, context, mutationOptions)
        : store.transferTask(id, input, context, mutationOptions)), {}, { operation: action, taskId: id });
    }
    const questionCommand = action === 'question-read' || action === 'question-resolve';
    requireValue(positional.length === (questionCommand ? 4 : 3), 'ARGUMENT_INVALID', 'The command requires the task ID' + (questionCommand ? ' and question ID.' : '.'));
    const id = taskIdentifier(positional[2], 'task ID');
    // contextFor fills missing assignment fences on fresh requests.
    // The service still observes current authority before any mutation.
    const revisionSupplied = flags.revision !== undefined && (action === 'claim' || action === 'comment' || questionCommand);
    const fencedWrite = flags.revision !== undefined && flags.assignment !== undefined &&
      ['renew', 'finish', 'bind-resource', 'review', 'author-accept'].includes(action);
    const readTask = () => (revisionSupplied || fencedWrite) ? null : store.getTask(id);
    if (action === 'show') {
      const { addresses, notice } = await import('./workers/addresses.mjs');
      const { taskNotice } = await import('./workers/directive-view.mjs');
      const task = store.readSnapshot(() => {
        const current = store.getTask(id);
        const incoming = notice(addresses(store.handoffs()).get(id), id, current.assignment?.id);
        const info = store.directives && taskNotice(store.directives(), actor, current);
        return { ...current, ...(incoming && { addressed: incoming }), ...(info && { directives: info }) };
      });
      return finishStoreRead({ ok: true, task }, { includeAcceptance: true, includeAssignmentStatus: true });
    }
    if (action === 'verify') {
      const task = store.getTask(id);
      const input = {
        requestId,
        ...(flags.revision === undefined ? {} : { expectedRevision: integer(flags.revision, 'revision', { min: 1 }) }),
        ...(flags.assignment === undefined ? {} : { assignmentId: flags.assignment }),
      };
      requireExecutionBudget(detailOperationContext);
      // A proof has no replayable Store receipt. Admit its complete coordinates before publication.
      const recovery = { ok: false, ...taskVerificationFacts({
        requestId, taskId: id, revision: task.revision, assignmentId: task.assignment?.id,
        verificationRef: 'verification:00000000-0000-4000-8000-000000000000',
      }), cleanupFailed: true, error: { code: 'X'.repeat(96) } };
      if (Buffer.byteLength(JSON.stringify(recovery) + '\n') > MAX_OUTPUT_BYTES) {
        primaryFailed = true;
        return taskAuthorControlRefusal({ requestId, taskId: id });
      }
      verificationTaskId = id;
      verificationDispatched = true;
      completedVerification = verifyTaskForCaller(profile, task, actor, input, { operationContext: detailOperationContext });
      requireExecutionBudget(detailOperationContext);
      return finishOutput(completedVerification);
    }
    const { context, previous, replay, task } = contextFor(store, action, id, flags, actor, requestId, readTask,
      action === 'renew' ? { ...observedFences, explicitRenewalNumber }
        : (assigned ? assigned.fences : observedFences),
      { projectId: profile.projectId, priorDispatch: mutationOptions.outcomeContext?.priorDispatch, ownerContext: taskOwnerContext });
    if (action === 'start') {
      const { commandRef, attemptId } = taskStartInput;
      const runId = task.run?.runId ?? runIdFor(profile.projectId, attemptId);
      const receipts = new Set(['.nomera-shift/operations/' + runId + '/reservation.json']);
      if (typeof task.run?.receiptRef === 'string') receipts.add(task.run.receiptRef);
      // Size reserves only, before launch can create a reservation or admit work.
      for (const receiptRef of receipts) requireValue(taskRecoveryFits({ requestId, taskId: id }, {
        runId, receiptRef, runState: 'interrupted', runnerState: 'interrupted',
        observationRef: 'details:' + '0'.repeat(36), observedAt: '+275760-09-13T00:00:00.000Z',
        observationOnly: false,
      }), 'OUTPUT_ID_BUDGET_EXCEEDED',
        'The complete task/request/run and observation coordinates cannot fit the required recovery reply.');
      const launched = await launch({ profile, store, task, actor, requestId, operationContext: detailOperationContext,
        commandRef, attemptId,
        expectedRevision: context.expectedRevision, assignmentId: context.assignmentId,
        ...(Object.hasOwn(context, 'assignmentGeneration') ? { assignmentGeneration: context.assignmentGeneration } : {}),
        ...(Object.hasOwn(context, 'ownerProof') ? { ownerProof: context.ownerProof } : {}),
        ...(Object.hasOwn(context, 'expectedPolicyRevision') ? { expectedPolicyRevision: context.expectedPolicyRevision } : {}),
        ...retainedObservationOptions(),
        onReservation: (reservation) => { trustedLaunch = reservation; },
        onCommitted: (result, { replayed = false } = {}) => { committedResult = result; committedReplayed = replayed; },
        onObserved: retainObserved,
      });
      retainObserved(launched.observation, { observationOnly: launched.observationOnly });
      return finishOutput({ ok: true, task: launched.task, requestId, ...recoveryFacts(),
        next: 'Inspect this existing run. A reserved or unknown state never authorizes a replacement start.' });
    }
    let outcome;
    let presentation;
    if (action === 'comment') {
      const input = { text: required(flags, 'text') };
      // Historical MCP/native comments may have omitted the optional kind.
      const retainedInput = previous?.operation === 'comment' && previous.request.targetId === id
        ? previous.request.input : null;
      const keepOmittedKind = !flags.question && retainedInput && typeof retainedInput === 'object'
        && !Array.isArray(retainedInput) && !Object.hasOwn(retainedInput, 'kind');
      if (!keepOmittedKind) input.kind = flags.question ? 'question' : 'note';
      const matched = replay ? matchTaskReplay(replay, 'comment', id,
        flags.question ? [input] : [{ text: input.text }, { text: input.text, kind: 'note' }], context,
        { allowOmittedGeneration: flags.generation === undefined, onReplayMatch,
          // Old events recorded the task owner, while an unfenced comment had null.
          // Both candidates must still match the original canonical digest exactly.
          allowUnfencedAssignment: flags.assignment === undefined && !flags.unassigned &&
            !Object.hasOwn(replay.event?.details ?? {}, 'requestAssignmentId') }) : { input, context };
      outcome = dispatchMutation(() => store.commentTask(id, matched.input, matched.context, mutationOptions));
    }
    else if (action === 'claim') {
      const retainedInput = previous?.operation === 'claim' && previous.request.targetId === id
        ? previous.request.input : null;
      // The ordinary claim default may have been recorded as explicit false.
      const keepExplicitFalse = !flags.prepare && retainedInput && typeof retainedInput === 'object'
        && !Array.isArray(retainedInput) && Object.hasOwn(retainedInput, 'prepare')
        && retainedInput.prepare === false;
      const input = flags.prepare ? { prepare: true } : keepExplicitFalse ? { prepare: false } : {};
      const matched = replay ? matchTaskReplay(replay, 'claim', id,
        flags.prepare ? [{ prepare: true }] : [{}, { prepare: false }], context,
        { allowOmittedGeneration: flags.generation === undefined, onReplayMatch }) : { input, context };
      outcome = dispatchMutation(() => store.claimTask(id, matched.input, matched.context, mutationOptions));
    }
    else if (action === 'bind-resource') outcome = dispatchMutation(() => store.bindResource(id, assigned.input, context, mutationOptions));
    else if (action === 'renew') outcome = dispatchMutation(() => store.renewTask(id, {
      progress: required(flags, 'progress'), evidence: required(flags, 'evidence'),
      ...(Object.hasOwn(flags, 'next') ? { nextAction: required(flags, 'next') } : {}),
    }, context, mutationOptions));
    else if (action === 'review') {
      const reviewed = dispatchMutation(() => store.reviewTask(id, assigned.input, context, mutationOptions));
      outcome = reviewed;
      // Preserve the actual commit before presentation reads any optional fields.
      committedResult = reviewed.result;
      committedReplayed = reviewed.replayed;
      presentation = reviewed.result.target?.kind === 'task'
        ? { reviewRef: reviewed.result.result.reviewRef, reviewDecision: reviewed.result.result.decision }
        : { reviewRef: reviewed.result.task.currentTechnicalReview.ref,
          reviewDecision: reviewed.result.task.currentTechnicalReview.decision };
    }
    else if (action === 'wait') {
      const runId = identifier(required(flags, 'run'), 'run ID');
      const publicInput = Object.freeze({
        runId, next: required(flags, 'next'),
        ...(flags.receipt === undefined ? {} : { receiptRef: flags.receipt }),
        ...(flags.release ? { release: true } : {}),
      });
      if (context.ownerProof !== undefined) context.ownerPublicInput = publicInput;
      if (replay) {
        outcome = replayWaitTask(replay, id, publicInput, context, { onReplayMatch });
      } else {
        let run;
        if (previous?.operation === 'wait' && previous.request.targetId === id) {
          run = { ...previous.request.input.run, runId };
          trustedInspection = previous.request.input.inspection;
          if (flags.receipt !== undefined) run.receiptRef = flags.receipt;
        } else {
          if (!previous) {
            // Admit selected coordinates before fresh inspection. Historical requests
            // retain their native replay/conflict path and known receipt facts.
            const receiptRef = flags.receipt !== undefined ? flags.receipt
              : task?.run?.runId === runId ? task.run.receiptRef : undefined;
            // A long selected receipt uses the legacy/raw reserve before inspection.
            // Check the genuine short-result form against the actual retained observation below.
            requireValue(taskRecoveryFits({ requestId, taskId: id }, { runId, receiptRef }, {
              reserveShortResult: typeof receiptRef !== 'string' ||
                Buffer.byteLength(JSON.stringify(receiptRef), 'utf8') <= 256,
            }), 'OUTPUT_ID_BUDGET_EXCEEDED',
              'The selected task/request/run and receipt coordinates cannot fit the required recovery reply.');
          }
          trustedInspection = await inspect(profile, task, {
            runId, receiptRef: flags.receipt, ...retainedObservationOptions(),
          });
          recoveryInspection = trustedInspection;
          if (!previous) {
            requireValue(taskRecoveryFits({ requestId, taskId: id },
              lifecyclePresentation(observedOperationFacts(null, trustedInspection, observationOnly))),
              'OUTPUT_ID_BUDGET_EXCEEDED',
              'The captured task/request/run and receipt coordinates cannot fit the required recovery reply.');
          }
          run = { runId, attemptId: trustedInspection.attemptId, resourceId: trustedInspection.resourceId, receiptRef: trustedInspection.receiptRef,
            instance: trustedInspection.instance, shiftVersion: trustedInspection.shiftVersion ?? VERSION };
          for (const key of Object.keys(run)) if (run[key] === undefined) delete run[key];
        }
        const retainedInput = previous?.operation === 'wait' && previous.request.targetId === id
          ? previous.request.input : null;
        // Preserve an omitted optional release field in the original wait request.
        const keepOmittedRelease = !flags.release && retainedInput && typeof retainedInput === 'object'
          && !Array.isArray(retainedInput) && !Object.hasOwn(retainedInput, 'release');
        const input = { run, nextAction: publicInput.next };
        if (!keepOmittedRelease) input.release = Boolean(flags.release);
        // Older committed receipts may predate the optional inspection field.
        // Replaying them must preserve their original payload exactly.
        if (trustedInspection !== undefined) input.inspection = trustedInspection;
        outcome = dispatchMutation(() => store.waitTask(id, input, context, mutationOptions));
        // Confirmed replay retains only facts present in the original wait input.
        if (outcome.replayed) recoveryInspection = trustedInspection ?? {
          runId: run.runId, receiptRef: run.receiptRef,
        };
      }
    } else if (action === 'resume') {
      if (replay) outcome = replayResumeTask(replay, id, context, { onReplayMatch });
      else {
        if (previous?.operation === 'resume' && previous.request.targetId === id) trustedInspection = previous.request.input.inspection;
        else {
          if (!previous) {
            const runId = task?.run?.runId, receiptRef = task?.run?.receiptRef;
            requireValue(taskRecoveryFits({ requestId, taskId: id }, { runId, receiptRef }, {
              reserveShortResult: typeof receiptRef !== 'string' ||
                Buffer.byteLength(JSON.stringify(receiptRef), 'utf8') <= 256,
            }), 'OUTPUT_ID_BUDGET_EXCEEDED',
              'The selected task/request/run and receipt coordinates cannot fit the required recovery reply.');
          }
          trustedInspection = await inspect(profile, task, retainedObservationOptions());
          recoveryInspection = trustedInspection;
          if (!previous) requireValue(taskRecoveryFits({ requestId, taskId: id },
            lifecyclePresentation(observedOperationFacts(null, trustedInspection, observationOnly))),
            'OUTPUT_ID_BUDGET_EXCEEDED',
            'The captured task/request/run and receipt coordinates cannot fit the required recovery reply.');
        }
        outcome = dispatchMutation(() => store.resumeTask(id, { inspection: trustedInspection }, context, mutationOptions));
        // Legacy replay retains only an observation actually stored with it.
        if (outcome.replayed) recoveryInspection = trustedInspection;
      }
    } else if (action === 'finish') outcome = dispatchMutation(() => store.finishTask(id, assigned.input, context, mutationOptions));
    else if (action === 'question-read') outcome = dispatchMutation(() => store.markQuestionRead(id, taskIdentifier(positional[3], 'question ID'), context, mutationOptions));
    else if (action === 'question-resolve') outcome = dispatchMutation(() => store.resolveQuestion(id, taskIdentifier(positional[3], 'question ID'), { resolution: required(flags, 'text') }, context, mutationOptions));
    else if (action === 'author-accept') outcome = dispatchMutation(() => store.recordAuthorAcceptance(id, authorDecision, context, mutationOptions));
    else fail('COMMAND_UNKNOWN', 'Unknown task command.');
    // Historical receipts are replayed unchanged. Expose their retained snapshot
    // only when one was actually captured; never inspect or publish to fill it in.
    if (taskLifecycleCommand && recoveryInspection)
      presentation = { ...presentation, ...observedOperationFacts(null, recoveryInspection) };
    return mutationOutput(outcome, presentation, { operation: action, taskId: id });
  } catch (error) {
    primaryFailed = true;
    if (requestPageCommand) return requestPageFailure(error, { input: requestPageInput, profile });
    if (taskAuthorCommand) return taskAuthorFailure(error, { input: taskAuthorInput });
    const primaryError = userError(error);
    if (!parsed && primaryError.code === 'ARGUMENT_TOO_LARGE') {
      return failureOutput({ ok: false, dispatched: false, effect: 'absent', error: primaryError });
    }
    if (!committedResult && (mutationDispatched || mutationIntentCompared) && profile && mutationErrorBinding) {
      const nativeEvidence = projectCommittedRequest(error, {
        requestId, projectId: profile.projectId, actorId: actor?.sessionUuid,
        targetKind: 'task', ...mutationErrorBinding }, StoreError);
      if (nativeEvidence && (!committedEvidence ||
          isDeepStrictEqual(nativeEvidence.committed, committedEvidence.committed))) committedEvidence = nativeEvidence;
    }
    const publicationDetails = lifecyclePublicationFailureDetails(primaryError);
    const value = committedResult ? {
      ok: false, requestId, committed: true, taskId: committedResult.task?.id, revision: committedResult.task?.revision,
      eventSeq: committedResult.eventSeq, receiptRef: committedResult.receiptRef, ...recoveryFacts(),
      error: historicalReceipt ? primaryError : { code: 'RESULT_COMMITTED_OUTPUT_FAILED', causeCode: primaryError.code,
        message: 'The task request committed, but its output could not be prepared. Use request show with this request ID; do not create a replacement request.',
        ...(publicationDetails ? { details: publicationDetails } : {}) },
    } : committedEvidence ? { ok: false, ...committedTaskFacts(committedEvidence),
      ...observedOperationFacts(null, recoveryInspection, observationOnly),
      error: { code: primaryError.code === 'ALREADY_COMMITTED' ? 'ALREADY_COMMITTED' : 'RESULT_COMMITTED_OUTPUT_FAILED',
        ...(primaryError.code === 'ALREADY_COMMITTED' ? {} : { causeCode: primaryError.code }),
        details: committedEvidence } }
      : { ok: false, requestId, ...recoveryFacts(),
      ...(taskStartIntentCommand ? { dispatched: false, effect: 'absent' } : {}),
      ...(mutationDispatched ? { dispatched: true,
        effect: isDefiniteTaskRefusal(error) ? 'absent' : 'unknown' } : {}),
      ...(!completedVerification && !trustedLaunch && !recoveryInspection && isDefiniteTaskRefusal(error)
        ? { effect: 'absent' } : {}),
      ...(initialization ? { initialization } : {}), error: primaryError };
    // Keep discovery guidance without returning private ancestor directory paths.
    if (sourceCommand && value.error.code === 'AMBIGUOUS_PROJECT') delete value.error.details;
    // A short receipt's primary failure also waits for close, so an actual
    // cleanup failure is retained without replacing the original error.
    if (taskLifecycleCommand || committedMutationFacts || committedEvidence || nativeHistoricalReceipt() || historicalLookupFailure) pendingLifecycleFailure = value;
    else return failureOutput(value);
  } finally {
    try { store?.close(); }
    catch {
      if (pendingLifecycleFailure) pendingLifecycleFailure.cleanupFailed = true;
      if (!primaryFailed) return failureOutput({
        ok: false, requestId, committed: Boolean(committedResult),
        ...(committedResult ? { taskId: committedResult.task?.id, revision: committedResult.task?.revision,
          eventSeq: committedResult.eventSeq, receiptRef: committedResult.receiptRef } : {}),
        ...recoveryFacts(),
        error: { code: 'STORE_CLOSE_FAILED',
          message: 'The local store could not close cleanly. Inspect the same request ID and current task state before retrying.' },
      });
    }
  }
  if (pendingLifecycleFailure) return failureOutput(pendingLifecycleFailure);
}
