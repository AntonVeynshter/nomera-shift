import { stopped } from './workers/directive-view.mjs';
import { createHash } from 'node:crypto';
import { canonicalJson } from './canonical-json.mjs';
import { assignmentExpiryMs, canAllocateAssignment, hasRevisionRoom } from './roles.mjs';
import { requireValue, ShiftError } from './errors.mjs';
import { createExecutionContext, requireExecutionBudget } from './execution-context.mjs';
import { captureRunObservation, selectLocalRunRecovery } from './runner.mjs';
import { reserveRun, startRun, inspectRun } from './lifecycle.mjs';
import { checkId, loadReservation, projectRoot, readCommand, runIdFor, verifyCommandResource } from './lifecycle-internal.mjs';
import { VERSION } from './version.mjs';

const OWNER_LAUNCH_FIELDS = [
  'projectId', 'taskId', 'attemptId', 'resourceId', 'taskRevision',
  'assignmentId', 'initiatingSessionId', 'shiftVersion', 'commandRef', 'commandDigest',
];

function freezeLaunchValue(value) {
  // The canonical JSON round trip has already produced an acyclic detached
  // tree. Freeze descendants first without imposing a call-stack depth limit.
  const pending = [value], containers = [];
  while (pending.length) {
    const item = pending.pop();
    if (item !== null && typeof item === 'object') {
      containers.push(item);
      for (const child of Object.values(item)) pending.push(child);
    }
  }
  while (containers.length) Object.freeze(containers.pop());
  return value;
}

function snapshotLaunchValue(value) {
  return freezeLaunchValue(JSON.parse(canonicalJson(value, { maxBytes: 64 * 1024 })));
}

const LAUNCH_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function launchText(value, field) {
  requireValue(typeof value === 'string' && value.trim().length > 0 && value.length <= 200,
    'INVALID_INPUT', field + ' must be a nonempty string of at most 200 characters.');
  return value;
}

// Match the public Store actorOf contract, including raw name/role text and
// omitted role -> null. Extra caller fields never enter the signed identity.
function captureLaunchActor(value) {
  requireValue(value && typeof value.sessionUuid === 'string' && LAUNCH_UUID.test(value.sessionUuid),
    'INVALID_ACTOR', 'actor.sessionUuid must be a UUID.');
  return snapshotLaunchValue({
    sessionUuid: value.sessionUuid.toLowerCase(),
    name: launchText(value.name, 'actor.name'),
    role: value.role == null ? null : launchText(value.role, 'actor.role'),
  });
}

// Preserve selected launch data across callbacks. This copy grants no profile
// provenance or authority; the configured Store still performs those checks.
function captureOwnerLaunchSelection(profile, task, commandRef) {
  requireValue(profile && task, 'INVALID_INPUT', 'Select the original launch project and task.');
  const commandDigest = profile.runner?.commands?.[commandRef];
  return {
    profile: Object.freeze({ ...profile,
      runner: profile.runner == null ? profile.runner : Object.freeze({ ...profile.runner,
        commands: Object.freeze(commandDigest === undefined ? {} : { [commandRef]: commandDigest }),
      }),
    }),
    task: Object.freeze({ ...task,
      assignment: task.assignment == null ? task.assignment : Object.freeze({ ...task.assignment,
        holder: task.assignment.holder == null ? task.assignment.holder : Object.freeze({ ...task.assignment.holder }),
      }),
      run: task.run == null ? task.run : Object.freeze({ ...task.run }),
    }),
  };
}

function launchOwnerDigest(value) {
  return createHash('sha256').update(canonicalJson(value, { maxBytes: 64 * 1024 })).digest('hex');
}

function requireOwnerPolicyRevision(value) {
  requireValue(value === null || (Number.isSafeInteger(value) && value > 0),
    'ROLE_POLICY_REVISION_REQUIRED', 'Owner authorization requires the original observed policy revision.');
}

// Snapshot caller data before receipt reads, callbacks or asynchronous work.
// This is transport only. Fresh owner authority remains the Store's decision.
function captureLaunchOwnerContext(ownerProof, expectedPolicyRevision) {
  const context = expectedPolicyRevision === undefined ? {} : { expectedPolicyRevision };
  if (ownerProof === undefined) return Object.freeze(context);
  requireOwnerPolicyRevision(expectedPolicyRevision);
  return Object.freeze({ ...context, ownerProof: snapshotLaunchValue(ownerProof) });
}

function launchOwnerIntent({ projectId, taskId, actor, requestId, expectedRevision,
  assignmentId, assignmentGeneration, expectedPolicyRevision, reservation }) {
  requireOwnerPolicyRevision(expectedPolicyRevision);
  return snapshotLaunchValue({
    projectId, actor, requestId, operation: 'launch', expectedPolicyRevision,
    operands: {
      targetId: taskId, expectedRevision: expectedRevision ?? null, assignmentId: assignmentId ?? null,
      ...(assignmentGeneration === undefined ? {} : { assignmentGeneration }),
      input: { reservation: Object.fromEntries(OWNER_LAUNCH_FIELDS.map(key => [key, reservation[key]])) },
    },
  });
}

/**
 * Prepare the exact owner signing input using a selected trusted profile, task
 * and actual actor. This read-only view is not admission: it never reserves a
 * run, calls Store, writes an observation, starts a process or creates a grant.
 * The caller must retain every original fence for the later ordinary start.
 */
export function buildLaunchOwnerIntent({ profile, task, actor, requestId, attemptId, commandRef,
  expectedRevision, assignmentId, assignmentGeneration, expectedPolicyRevision,
  operationContext, ownerProof } = {}) {
  requireValue(ownerProof === undefined, 'INVALID_INPUT',
    'Prepare an unsigned launch intent separately from an owner-authorized start.');
  requireValue(profile?.runner?.adapter === 'local', 'LAUNCH_NOT_CONFIGURED',
    'The selected project must explicitly configure runner.adapter=local and approved command digests.');
  requireOwnerPolicyRevision(expectedPolicyRevision);
  launchText(requestId, 'requestId');
  const actualActor = captureLaunchActor(actor);
  requireValue(Number.isSafeInteger(assignmentGeneration) && assignmentGeneration >= 0,
    'INVALID_INPUT', 'A launch signing view requires the observed assignmentGeneration.');
  requireValue(task?.assignmentGeneration === assignmentGeneration &&
    task.assignment?.generation === assignmentGeneration,
  'STALE_ASSIGNMENT', 'The observed assignment generation changed before preparing the intent.');
  requireValue(typeof task.assignment?.holder?.sessionUuid === 'string' &&
    task.assignment.holder.sessionUuid.toLowerCase() === actualActor.sessionUuid &&
    task.assignment.id === assignmentId,
  'STALE_ASSIGNMENT', 'Only the selected assigned session may prepare this launch intent.');
  requireValue(Number.isSafeInteger(expectedRevision) && expectedRevision > 0 &&
    task.revision === expectedRevision,
  'REVISION_CONFLICT', 'The task changed before preparing the intent.');
  requireValue(!task.run, 'RUN_CONFLICT', 'Inspect the existing operation before preparing a new launch.');
  requireValue(hasRevisionRoom(task, 3), 'REVISION_EXHAUSTED', 'No recovery revisions remain for this launch.');
  const expiresAt = assignmentExpiryMs(task.assignment);
  requireValue(Number.isFinite(expiresAt), 'ASSIGNMENT_EXPIRY_UNKNOWN',
    'The retained assignment has no valid expiry.');
  requireValue(expiresAt > Date.now(), 'ASSIGNMENT_EXPIRED',
    'The assignment expired before preparing the intent.');
  requireValue(typeof task.resource === 'string' && task.resource.length > 0,
    'RESOURCE_REQUIRED', 'A launch signing view requires the existing named task resource.');
  const reservation = {
    projectId: profile.projectId, taskId: task.id, attemptId, resourceId: task.resource,
    taskRevision: expectedRevision, assignmentId, initiatingSessionId: actualActor.sessionUuid,
    shiftVersion: VERSION, commandRef,
  };
  for (const key of ['projectId', 'taskId', 'attemptId', 'resourceId', 'assignmentId', 'initiatingSessionId']) {
    checkId(reservation[key], key);
  }
  const expectedDigest = profile.runner.commands?.[commandRef];
  requireValue(typeof expectedDigest === 'string' && /^[a-f0-9]{64}$/.test(expectedDigest),
    'COMMAND_NOT_APPROVED', 'The project profile has not approved this exact command specification.');
  // Capture every selected signing value before a supplied budget callback can
  // change its caller-owned profile, task or actor. Filesystem work stays budgeted.
  const selectedRoot = profile.root;
  const runtime = { operationContext: createExecutionContext({ operationContext }) };
  requireExecutionBudget(runtime.operationContext);
  const root = projectRoot(selectedRoot, runtime);
  const { command, commandDigest } = readCommand(root, commandRef, expectedDigest, runtime);
  verifyCommandResource(command, reservation.resourceId);
  reservation.commandDigest = commandDigest;
  return launchOwnerIntent({ projectId: reservation.projectId, taskId: reservation.taskId, actor: actualActor,
    requestId, expectedRevision, assignmentId, assignmentGeneration, expectedPolicyRevision, reservation });
}

// Match retained evidence only. No owner/grant lookup, signature verifier or
// authority clock is used on this path; a successful match permits observation.
function retainedLaunchEvent(store, projectId, taskId, requestId, runtime) {
  requireValue(typeof store.events === 'function', 'PROJECT_OWNER_PROOF_MISMATCH',
    'The retained launch requires its public owner event evidence.');
  let afterSeq = 0;
  for (;;) {
    requireExecutionBudget(runtime.operationContext);
    const page = store.events({ afterSeq, taskId, limit: 100 });
    requireExecutionBudget(runtime.operationContext);
    requireValue(page && Array.isArray(page.items) && page.items.length <= 100 &&
      typeof page.hasMore === 'boolean' && Number.isSafeInteger(page.nextSeq),
    'HELPER_PROTOCOL', 'The public launch event page is invalid.');
    let cursor = afterSeq;
    for (const event of page.items) {
      requireValue(event && Number.isSafeInteger(event.seq) && event.seq > cursor &&
        event.projectId === projectId && event.taskId === taskId,
      'HELPER_PROTOCOL', 'The public launch event page changed identity or cursor order.');
      cursor = event.seq;
    }
    requireValue(page.nextSeq === cursor && (!page.hasMore || cursor > afterSeq),
      'HELPER_PROTOCOL', 'The public launch event cursor did not describe its page.');
    const matches = page.items.filter(event => event.details?.requestId === requestId);
    requireValue(matches.length <= 1, 'REQUEST_ID_CONFLICT',
      'The retained request has contradictory launch events.');
    if (matches.length === 1) return matches[0];
    requireValue(page.hasMore, 'PROJECT_OWNER_PROOF_MISMATCH',
      'The existing operation has no retained matching owner launch event.');
    afterSeq = cursor;
  }
}

function matchOwnerLaunchHistory({ profile, store, task, actor, requestId, attemptId, commandRef,
  expectedRevision, assignmentId, assignmentGeneration, ownerContext, previous,
  originalReservation, runtime }) {
  requireValue(previous, 'PROJECT_OWNER_PROOF_MISMATCH',
    'An existing run alone does not establish this owner request history.');
  const reservation = originalReservation ?? loadReservation(profile.root,
    runIdFor(profile.projectId, attemptId), undefined, runtime).reservation;
  const conflict = condition => requireValue(condition, 'REQUEST_ID_CONFLICT',
    'The retained launch does not match the original owner request and execution evidence.');
  conflict(reservation.projectId === profile.projectId && reservation.taskId === task.id &&
    reservation.attemptId === attemptId && reservation.commandRef === commandRef &&
    reservation.taskRevision === expectedRevision && reservation.assignmentId === assignmentId &&
    reservation.initiatingSessionId === actor.sessionUuid);
  const intent = launchOwnerIntent({ projectId: profile.projectId, taskId: task.id, actor,
    requestId, expectedRevision, assignmentId, assignmentGeneration,
    expectedPolicyRevision: ownerContext.expectedPolicyRevision, reservation });
  if (previous.request) {
    const request = previous.request;
    conflict(request.projectId === profile.projectId && request.operation === 'launch' &&
      request.targetId === task.id && request.expectedRevision === expectedRevision &&
      request.assignmentId === assignmentId &&
      Object.hasOwn(request, 'assignmentGeneration') === (assignmentGeneration !== undefined) &&
      request.assignmentGeneration === assignmentGeneration &&
      canonicalJson(request.actor) === canonicalJson(actor));
    const originalIntent = launchOwnerIntent({ projectId: request.projectId, taskId: request.targetId,
      actor: request.actor, requestId, expectedRevision: request.expectedRevision,
      assignmentId: request.assignmentId, assignmentGeneration: request.assignmentGeneration,
      expectedPolicyRevision: ownerContext.expectedPolicyRevision, reservation: request.input.reservation });
    conflict(launchOwnerDigest(originalIntent) === launchOwnerDigest(intent));
  }
  const committed = previous.result;
  // Native short receipts retain the same closed owner projection as the
  // older full request. A present malformed projection is never legacy data.
  const retainedRequest = previous.request ? previous.request : committed;
  if (retainedRequest !== null && retainedRequest !== undefined &&
    Object.hasOwn(retainedRequest, 'projectOwner')) {
    const retained = retainedRequest.projectOwner, payload = ownerContext.ownerProof?.payload;
    const keys = ['proofDigest', 'expectedPolicyRevision', 'ownerId', 'ownerBindingRevision', 'grantId'];
    conflict(retained && typeof retained === 'object' && !Array.isArray(retained) &&
      Object.keys(retained).length === keys.length && keys.every(key => Object.hasOwn(retained, key)) &&
      retained.proofDigest === launchOwnerDigest(ownerContext.ownerProof) &&
      retained.expectedPolicyRevision === ownerContext.expectedPolicyRevision &&
      retained.ownerId === payload?.ownerId && retained.ownerBindingRevision === payload?.ownerBindingRevision &&
      retained.grantId === (payload?.kind === 'grant' ? payload.grantId : null));
    if (!previous.request) {
      // Native retention hashes the canonical Store request, not the signed
      // intent or proof alone. Keep the original actor and every operand fence.
      const { projectId, actor, operation, operands } = intent;
      const originalRequest = { projectId, operation, actor, ...operands, projectOwner: retained };
      conflict(retainedRequest.digest === launchOwnerDigest(originalRequest));
    }
  }
  const event = retainedLaunchEvent(store, profile.projectId, task.id, requestId, runtime);
  conflict(typeof event.id === 'string' && LAUNCH_UUID.test(event.id) &&
    typeof event.at === 'string' && Number.isFinite(Date.parse(event.at)) &&
    event.action === 'launch' && event.beforeRevision === expectedRevision &&
    event.afterRevision === expectedRevision + 1 &&
    canonicalJson(event.actor) === canonicalJson(actor) &&
    event.details.requestId === requestId &&
    event.details.assignmentBefore === assignmentId && event.details.assignmentAfter === assignmentId &&
    event.details.stateAfter === 'waiting' && event.details.runId === reservation.runId &&
    event.details.commandDigest === reservation.commandDigest);
  if (!previous.request && committed !== null && committed !== undefined &&
    Object.hasOwn(committed, 'projectOwner')) {
    // Launch still requires its event; only renewal commits are eventless.
    conflict(committed.revision === event.afterRevision && committed.eventSeq === event.seq);
  }
  const linked = previous.request ? committed?.task?.run : committed?.result;
  const grantId = linked?.launchGrant?.grantId ?? linked?.grantId;
  conflict(linked?.runId === reservation.runId && linked?.commandDigest === reservation.commandDigest &&
    typeof grantId === 'string' && grantId.length > 0 && event.details.grantId === grantId);
  if (previous.request) {
    conflict(committed.requestId === requestId && committed.task.id === task.id &&
      committed.task.revision === event.afterRevision && committed.eventSeq === event.seq);
  }
  const audit = event.details.projectOwner;
  requireValue(audit && typeof audit === 'object' && !Array.isArray(audit),
    'PROJECT_OWNER_PROOF_MISMATCH', 'The retained launch event has no owner proof evidence.');
  const proof = ownerContext.ownerProof, payload = proof?.payload;
  conflict(payload && ['intent', 'grant'].includes(payload.kind) &&
    audit.proofDigest === launchOwnerDigest(proof) && audit.intentDigest === launchOwnerDigest(intent) &&
    audit.policyRevision === ownerContext.expectedPolicyRevision && audit.executorId === actor.sessionUuid &&
    audit.ownerId === payload.ownerId && audit.ownerBindingRevision === payload.ownerBindingRevision &&
    Number.isSafeInteger(audit.ownerBindingRevision) && audit.ownerBindingRevision > 0);
  if (payload.kind === 'grant') {
    conflict(audit.authorityKind === 'project_owner_delegation' &&
      payload.granteeId === actor.sessionUuid && audit.grantId === payload.grantId &&
      Number.isSafeInteger(audit.grantRevision) && audit.grantRevision > 0);
  } else {
    conflict(audit.authorityKind === 'project_owner' && audit.ownerId === actor.sessionUuid &&
      !Object.hasOwn(audit, 'grantId') && !Object.hasOwn(audit, 'grantRevision'));
  }
  return reservation;
}

/** Admit through the one task authority before the lifecycle can spawn anything. */
export async function launchTask({ profile, store, task, actor, requestId, attemptId, commandRef,
  expectedRevision, assignmentId, assignmentGeneration, ownerProof, expectedPolicyRevision,
  operationContext, retainObservation = false,
  onReservation = () => {}, onCommitted = () => {}, onObserved = () => {}, onRecovery = () => {},
  onPublication = () => {} }) {
  const ownerContext = captureLaunchOwnerContext(ownerProof, expectedPolicyRevision);
  if (ownerProof !== undefined) {
    actor = captureLaunchActor(actor);
    ({ profile, task } = captureOwnerLaunchSelection(profile, task, commandRef));
  }
  const runtime = { operationContext: createExecutionContext({ operationContext }) };
  requireExecutionBudget(runtime.operationContext);
  const retainRecovery = (error, recoveryTask, fallback, observationOnly) => {
    const known = selectLocalRunRecovery(error, profile, recoveryTask, {
      runId: recoveryTask.run.runId, receiptRef: recoveryTask.run.receiptRef, fallback,
    });
    if (known) {
      try { onRecovery(known, { observationOnly }); }
      catch { /* Keep the original failure, including its known commit and receipt. */ }
    }
  };
  const captureObservation = (observation, recoveryTask, observationOnly) => {
    if (!retainObservation) return observation;
    // Keep launch's raw state/callback contract. Only our own confirmed capture
    // may attach observationRef; a phase record or supplied field is not proof.
    const { observationRef: ignoredReference, ...raw } = observation;
    const outward = (known) => ({ ...raw,
      ...(known.observationRef === undefined ? {} : { observationRef: known.observationRef }) });
    const normalized = captureRunObservation(profile, recoveryTask, raw, {
      runId: recoveryTask.run.runId, receiptRef: recoveryTask.run.receiptRef,
      ...runtime,
      onRecovery: (known, metadata) => onRecovery(outward(known), { observationOnly, ...metadata }),
      onPublication: (publication, known) => onPublication(publication, outward(known), { observationOnly }),
    });
    return outward(normalized);
  };
  requireValue(profile.runner?.adapter === 'local', 'LAUNCH_NOT_CONFIGURED',
    'The selected project must explicitly configure runner.adapter=local and approved command digests.');
  const previous = store.getRequest(requestId);
  let originalReservation;
  if (previous) {
    if (previous.request) {
      const request = previous.request;
      requireValue(request.operation === 'launch' && request.targetId === task.id &&
        request.input?.reservation?.attemptId === attemptId && request.input?.reservation?.commandRef === commandRef,
      'REQUEST_ID_CONFLICT', 'This request ID belongs to a different committed action.');
    } else {
      const receipt = previous.result;
      requireValue(receipt?.requestId === requestId && receipt.operation === 'launch' &&
        receipt.projectId === profile.projectId && receipt.target?.kind === 'task' &&
        receipt.target.id === task.id && receipt.result?.runId === runIdFor(profile.projectId, attemptId),
      'REQUEST_ID_CONFLICT', 'This request ID belongs to a different committed action.');
      // A short receipt omits commandRef. Bind it to the original immutable
      // reservation; today's command approval or task holder is not that fact.
      const { reservation } = loadReservation(profile.root, receipt.result.runId, undefined, runtime);
      originalReservation = reservation;
      requireValue(reservation.projectId === profile.projectId && reservation.taskId === task.id &&
        reservation.attemptId === attemptId && reservation.commandRef === commandRef &&
        reservation.commandDigest === receipt.result.commandDigest &&
        reservation.initiatingSessionId === receipt.actorId &&
        (receipt.result.attemptId === undefined || receipt.result.attemptId === attemptId) &&
        (ownerProof !== undefined || !task.run ||
          (task.run.runId === reservation.runId && task.run.receiptRef === reservation.receiptRef)),
      'REQUEST_ID_CONFLICT', 'This request ID belongs to a different committed action.');
    }
  }
  if (ownerProof !== undefined && (previous || task.run)) {
    const reservation = matchOwnerLaunchHistory({ profile, store, task, actor, requestId,
      attemptId, commandRef, expectedRevision, assignmentId, assignmentGeneration, ownerContext,
      previous, originalReservation, runtime });
    const recoveryTask = { ...task, resource: reservation.resourceId,
      run: { ...Object.fromEntries(OWNER_LAUNCH_FIELDS.map(key => [key, reservation[key]])),
        runId: reservation.runId, receiptRef: reservation.receiptRef } };
    onCommitted(previous.result, { replayed: true });
    let observation;
    try { observation = await inspectRun({ projectRoot: profile.root, runId: reservation.runId,
      receiptRef: reservation.receiptRef, ...runtime }); }
    catch (error) { retainRecovery(error, recoveryTask, reservation, true); throw error; }
    observation = captureObservation(observation, recoveryTask, true);
    onObserved(observation, { observationOnly: true });
    return { task, observation, observationOnly: true, requestId,
      committed: previous.result, replayed: true };
  }
  if (task.run) {
    requireValue(task.run.attemptId === attemptId && task.run.commandRef === commandRef,
      'RUN_CONFLICT', 'This task already has an operation. Inspect its existing attempt; do not start a replacement.');
    const historical = previous ? { committed: previous.result, replayed: true } : null;
    if (historical) onCommitted(historical.committed, { replayed: true });
    // A discoverable store grant can outlive the caller before a lifecycle claim
    // is written. Even then a new CLI observes only; it cannot re-enter launch.
    let observation;
    try { observation = await inspectRun({ projectRoot: profile.root, runId: task.run.runId,
      receiptRef: task.run.receiptRef, ...runtime }); }
    catch (error) { retainRecovery(error, task, undefined, true); throw error; }
    observation = captureObservation(observation, task, true);
    onObserved(observation, { observationOnly: true });
    return { task, observation, observationOnly: true, requestId, ...(historical ?? {}) };
  }
  if (!previous) {
    requireValue(Number.isSafeInteger(assignmentGeneration) && assignmentGeneration >= 0,
      'INVALID_INPUT', 'A new launch requires the observed assignmentGeneration.');
    requireValue(task.assignmentGeneration === assignmentGeneration &&
      task.assignment?.generation === assignmentGeneration,
      'STALE_ASSIGNMENT', 'The observed assignment generation changed before reservation.');
  }
  requireValue(typeof task.assignment?.holder?.sessionUuid === 'string' &&
    task.assignment.holder.sessionUuid.toLowerCase() === actor.sessionUuid &&
    task.assignment?.id === assignmentId, 'STALE_ASSIGNMENT', 'Only the current assigned session may admit a new operation.');
  requireValue(task.revision === expectedRevision, 'REVISION_CONFLICT', 'The task changed before reservation.');
  const expiresAt = assignmentExpiryMs(task.assignment);
  requireValue(Number.isFinite(expiresAt), 'ASSIGNMENT_EXPIRY_UNKNOWN', 'The retained assignment has no valid expiry; a new reservation requires a known live lease.');
  requireValue(expiresAt > Date.now(), 'ASSIGNMENT_EXPIRED', 'The assignment expired before reservation.');
  requireValue(typeof task.resource === 'string' && task.resource.length > 0,
    'RESOURCE_REQUIRED', 'A new operation requires a named task resource.');
  const expectedDigest = profile.runner.commands?.[commandRef];
  requireValue(typeof expectedDigest === 'string' && /^[a-f0-9]{64}$/.test(expectedDigest),
    'COMMAND_NOT_APPROVED', 'The project profile has not approved this exact command specification.');
  // Refuse new reservations early. Writer admission checks again after this observation.
  if (!previous && store.directives) requireValue(!stopped(store.directives(), actor, task),
    'DIRECTIVE_STOP', 'Work paused. Check the current task brief before continuing.');
  // An admitted process can outlive its lease. Do not even reserve a new
  // attempt if an expired holder could not be replaced and then released.
  if (!previous) requireValue(canAllocateAssignment(task), 'ASSIGNMENT_GENERATION_EXHAUSTED',
    'No successor generation would remain to reconcile this operation after expiry.');
  if (!previous) requireValue(hasRevisionRoom(task, 3), 'REVISION_EXHAUSTED',
    'A launch needs revisions for admission, successor custody and final inspection.');
  readCommand(profile.root, commandRef, expectedDigest, runtime);
  const runId = runIdFor(profile.projectId, attemptId);
  const recoveryTask = { ...task, run: { runId, attemptId, resourceId: task.resource,
    taskRevision: expectedRevision, assignmentId, initiatingSessionId: actor.sessionUuid,
    commandRef, commandDigest: expectedDigest, shiftVersion: VERSION,
    receiptRef: '.nomera-shift/operations/' + runId + '/reservation.json' } };
  // A persisted reservation is still a known fact when its newly read command
  // is no longer approved. Relax only this observation pin, never admission.
  const reservationPins = { ...recoveryTask.run };
  delete reservationPins.commandDigest;
  const reservationRecoveryTask = { ...task, run: reservationPins };
  let returned;
  try { returned = await reserveRun({ projectRoot: profile.root, projectId: profile.projectId,
    taskId: task.id, attemptId, resourceId: task.resource, taskRevision: expectedRevision,
    assignmentId, initiatingSessionId: actor.sessionUuid, commandRef, shiftVersion: VERSION, ...runtime }); }
  catch (error) { retainRecovery(error, reservationRecoveryTask, undefined, true); throw error; }
  const { replayed: ignoredReplay, ...reserved } = returned;
  try { requireValue(reserved.commandDigest === expectedDigest, 'COMMAND_CHANGED', 'The command changed during reservation.'); }
  catch (error) { retainRecovery(error, reservationRecoveryTask, reserved, true); throw error; }
  let committed, replayed = false, observation;
  try { observation = await startRun({ projectRoot: profile.root, runId: reserved.runId,
    receiptRef: reserved.receiptRef, ...runtime,
    authorizeStart: (reservation) => {
      onReservation(reservation);
      const admission = store.authorizeLaunchTask(task.id, { reservation },
        { requestId, actor, expectedRevision, assignmentId, ...ownerContext,
          ...(assignmentGeneration === undefined ? {} : { assignmentGeneration }) }, { includeOutcome: true });
      committed = admission.result;
      replayed = admission.replayed;
      onCommitted(committed, { replayed });
      requireValue(replayed === false, 'LAUNCH_ALREADY_COMMITTED',
        'This admission was already committed; observe the existing operation without acquiring a launch claim.');
      // During the store transition a fresh admission can already be short.
      // Its grant belongs to the exact immutable reservation given by lifecycle,
      // never to a later task projection or a reconstructed historical result.
      if (committed.task?.run?.launchGrant) return committed.task.run.launchGrant;
      const grant = committed.result;
      requireValue(grant?.runId === reservation.runId &&
        grant.commandDigest === reservation.commandDigest,
      'LAUNCH_NOT_AUTHORIZED', 'The store did not confirm the original linked launch reservation.');
      return { ...reservation, grantId: grant.grantId,
        authorized: true, reservationAttached: true };
    },
  }); } catch (error) {
    if (!replayed || !(error instanceof ShiftError) || error.code !== 'LAUNCH_ALREADY_COMMITTED') {
      retainRecovery(error, recoveryTask, reserved, !committed || replayed);
      throw error;
    }
    try { observation = await inspectRun({ projectRoot: profile.root, runId: reserved.runId,
      receiptRef: reserved.receiptRef, ...runtime }); }
    catch (inspectionError) {
      retainRecovery(inspectionError, recoveryTask, reserved, true);
      throw inspectionError;
    }
  }
  const observationOnly = !committed || replayed;
  observation = captureObservation(observation, recoveryTask, observationOnly);
  // Preserve the observed operation before the separate task projection can fail.
  onObserved(observation, { observationOnly });
  return { task: store.getTask(task.id), observation, observationOnly, requestId, committed };
}
