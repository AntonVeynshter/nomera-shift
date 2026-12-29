import { assignmentStatus } from './workers/assignment-view.mjs';
import { recentFirst } from './workers/freshness.mjs';
import { compact, overview, taskNotice } from './workers/directive-view.mjs';
import { addresses, notice } from './workers/addresses.mjs';
import { createRequire } from 'node:module';
import { nextUpdate } from './next-update.mjs';
import { briefNote, noteAccess } from './workers/note-access.mjs';
import { dependencyIds } from './dependency-ids.mjs';
import { assignmentLimitAdvice, pageTask, pending, runAdvice, runInfo, terminal, uuid } from './inspection.mjs';
import { assertManualCriterion, independentReviewPolicy, isManualCriterion, normalizeManualReviewerSessionIds, manualReviewerRoles, liveReviewerSeat, isManualReviewer } from './manual-review-policy.mjs';
import { reviewMatchesTask } from './technical-review-binding.mjs';
import { reviewAdvice, reviewerPoolPolicy } from './workers/review-authority.mjs';
import { storedArtifactCriterion } from './artifacts.mjs';
import { storedDeploymentCriterion } from './verification.mjs';
import { createHash } from 'node:crypto';
import { requireValue } from './errors.mjs';
import { requireExecutionBudget } from './execution-context.mjs';
import { assignmentTimeMs, hasRevisionRoom, canAllocateAssignment, leaseFacts, uncertainPeer, isRoleId, roleRank, validateRoleRegistry } from './roles.mjs';
import { taskStoreOptions } from './profile-composition.mjs';
import { openStore } from './store.mjs';
import { authorizeTaskOperation } from './task-operations.mjs';
import { detailWriter, shortenUtf8, summarizeTask } from './format.mjs';

const selectors = ['task', 'role', 'me', 'takeovers'];
export const briefSchema = {
  type: 'object', additionalProperties: false,
  properties: {
    task: { type: 'string', minLength: 1, maxLength: 200 },
    role: { type: 'string', minLength: 1, maxLength: 200 },
    me: { type: 'boolean', enum: [true] }, takeovers: { type: 'boolean', enum: [true] },
    offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
    snapshot: { type: 'string', pattern: '^[a-f0-9]{64}$' },
  },
};

export function briefScope(input, actor) {
  const keys = selectors.filter(key => Object.hasOwn(input, key));
  const scope = keys[0] ?? 'project';
  const offset = input.offset ?? 0;
  requireValue(keys.length <= 1 && (['task', 'role'].includes(scope)
    ? typeof input[scope] === 'string' && input[scope].trim() && input[scope].length <= 200
    : scope === 'project' || input[scope] === true) &&
    Number.isSafeInteger(offset) && offset >= 0 &&
    (input.snapshot === undefined ? !offset : scope !== 'task' && /^[a-f0-9]{64}$/.test(input.snapshot)),
  'BRIEF_INPUT_INVALID', 'Select one brief scope. Continue lists with offset and snapshot together.');
  requireValue(actor || !['me', 'takeovers'].includes(scope), 'AGENT_ID_REQUIRED', 'This brief requires a caller.');
  return scope;
}

function lease(task, now) {
  return leaseFacts(task, now).state;
}

function operation(task, view, actor) {
  const run = task.run;
  if (!run) {
    const archived = task.runHistory?.at?.(-1);
    return archived ? { id: archived.runId, state: archived.state ?? 'unknown', historical: true,
      archivedAt: archived.archivedAt, pending: false, action: 'Inspect the archived result before starting.' } : null;
  }
  return { ...runInfo(task, view, actor), pending: pending(task) };
}

function checkpoint(assignment, historical) {
  if (!assignment?.progress?.trim?.() || !uuid(assignment.holder) ||
      !Number.isFinite(assignmentTimeMs(assignment.renewedAt))) return null;
  return { historical, by: uuid(assignment.holder), at: assignment.renewedAt,
    text: assignment.progress, evidence: assignment.evidence ?? null };
}

// M03 renewals do not advance the task revision. Never infer progress from expiry.
function progress(store, task, context) {
  const current = checkpoint(task.assignment, false);
  if (current && Date.parse(task.updatedAt) > assignmentTimeMs(current.at)) current.taskChanged = true;

  // Newest first: a more recent handoff, even one that kept the same
  // instruction, always supersedes an older plan. Renewals have no event.
  let beforeSeq = null, revision = task.revision, planKnown = false, edited = false;
  let previous, plan, uncertain = Boolean(task.assignment?.progress && !current);
  const result = gap => ({
    ...(current ?? previous ?? { status: gap || uncertain ? 'incomplete' : 'none recorded' }),
    ...plan,
    ...(gap && { historyGap: { reason: gap, beforeSeq, afterSeq: 0,
      resume: 'Read history for this task from afterSeq 0. Follow nextSeq to the gap.' } }),
  });

  for (let page = 0; page < 32; page++) {
    requireExecutionBudget(context);
    const batch = store.events({ taskId: task.id, beforeSeq, limit: 64 });
    for (const event of batch.items) {
      if (event.afterRevision > task.revision) return { status: 'changed' };
      if (event.afterRevision !== revision) return result('missing revision');
      revision = event.beforeRevision;
      beforeSeq = event.seq;
      const details = event.details ?? {};
      const prior = details.previousAssignment;
      const rejected = event.action === 'author_acceptance' && details.decision === 'rejected';
      if (!planKnown && (event.action === 'takeover' || rejected)) {
        planKnown = true;
        const before = details.previousNextAction;
        if (typeof before === 'string' && before && before !== details.nextAction) {
          plan = { previousNextAction: before, previousPlanSource: {
            event: event.seq, at: event.at, holder: uuid(prior?.holder) ?? null } };
        }
      }
      if (!current && !previous && !uncertain) {
        const found = checkpoint(prior, true);
        if (found) previous = { ...found, event: event.seq, ...(edited && { taskChanged: true }) };
        else if (prior?.progress || (event.action === 'wait' && details.released === true && !prior) ||
          ((rejected || ['takeover', 'transfer', 'reassign', 'release'].includes(event.action)) &&
            !Object.hasOwn(details, 'previousAssignment'))) uncertain = true;
      }
      if (planKnown && (current || previous)) return result();
      if (event.action === 'edit' || event.action === 'reopen') edited = true;
    }
    if (!batch.hasMore) return result(revision === 0 ? null : 'missing revision');
  }
  return result('older events not read');
}

// A brief checks only stored facts. Finish still resolves the permanent
// event, rechecks authority and hashes the actual evidence and subject.
// Visibility is independent of permission. A UUID grant alone is no
// evidence of a current team assignment or of a running agent process.
function reviewerPool(profile, view) {
  const roles = manualReviewerRoles(profile.acceptance?.manualReviewerRoleIds);
  const active = new Set();
  for (const task of view.tasks) {
    if (roles && !roles.includes(task.role)) continue;
    const role = view.roles.get(task.role);
    const seat = liveReviewerSeat(task, roles ? role : role ?? { id: task.role }, view.now);
    if (seat) active.add(seat.sessionUuid);
  }
  const eligible = roles ? [...active] : normalizeManualReviewerSessionIds(profile.acceptance?.manualReviewerSessionIds);
  return reviewerPoolPolicy(roles, eligible, active, profile.acceptance);
}

function reviewCoverage(pool, task) {
  const authors = task ? independentReviewPolicy(task.acceptance.criterion)?.authors ?? [] : [];
  const holder = uuid(task?.assignment?.holder);
  const eligible = pool.eligible.filter(id => !authors.includes(id)
    && (!task || !pool.separate || (holder && id !== holder)));
  const live = eligible.filter(id => pool.active.has(id) && id !== holder).length;
  return { eligible, coverage: { live, ...(live === 0 &&
    { warning: 'No independent reviewer with a live assignment. Check the reviewer policy and team.' }) } };
}

function manualAdvice(task, view, profile, actor, holder, questions, dependencies) {
  const criterion = task.acceptance.criterion;
  assertManualCriterion(criterion);
  const { eligible } = reviewCoverage(view.reviewers, task);
  const review = task.currentTechnicalReview;
  if (review?.decision === 'accepted' && (view.retained ? view.retained(review) :
      eligible.includes(uuid(review.reviewer)) && view.matchesSubmission(review)) &&
      reviewMatchesTask(task, review)) {
    if (!holder) return 'Refer reviewRef to the holder for finish checks';
    if (!authorizeTaskOperation(profile, { action: 'finish', actor, task })) return 'Check finish authority with project owner';
    if (task.blocker || (task.run && task.run.state !== 'completed') ||
        questions.count !== 0 || dependencies.some(dep => dep.state !== 'completed'))
      return 'Resolve outstanding finish checks first. Recheck reviewRef against the updated task';
    return 'Complete evidence and readiness checks before task finish --evidence <reviewRef>';
  }
  const reason = review?.decision === 'rejected' ? 'Review rejected. Address feedback. '
    : review ? 'Stale review. ' : '';
  if (!eligible.length) return reason + (view.reviewers.roleBased && profile.acceptance.manualReviewerRoleIds.length
    ? 'No live reviewer. Another session must claim a reviewer role task'
    : 'No eligible manual reviewer. Contact project owner');
  return reason + (eligible.includes(uuid(actor)) ? 'task review' : 'Request manual review from an authorized reviewer');
}

function verificationAdvice(task, view, actor, profile, questions, dependencies) {
  if (pending(task) || terminal(task) || task.state === 'awaiting_author') return runAdvice(task, view.now, actor);
  const limit = assignmentLimitAdvice(task, view.now);
  if (limit) return limit;
  const lease = leaseFacts(task, view.now);
  if (lease.state === 'expired' && !view.allowed) return 'Takeover disabled. Contact coordinator';
  if (lease.state !== 'live' || task.assignment.id == null) return runAdvice(task, view.now, actor);
  if (task.assignment.generation !== task.assignmentGeneration) return 'Check assignment with coordinator';
  const holder = lease.sessionUuid === uuid(actor);
  try {
    const criterion = task.acceptance?.criterion;
    if (isManualCriterion(criterion)) return manualAdvice(task, view, profile, actor, holder, questions, dependencies);
    if (criterion?.type === 'deployment-manifest') storedDeploymentCriterion(task);
    else storedArtifactCriterion(task);
    return holder ? 'task verify' : 'Contact the current holder for verification';
  } catch (error) {
    if (['INVALID_MANUAL_CRITERION', 'INVALID_INDEPENDENT_REVIEW', 'UNSUPPORTED_CRITERION',
      'ARTIFACT_CRITERION_INVALID', 'DEPLOYMENT_CRITERION_INVALID'].includes(error.code))
      return 'Unsupported or invalid criterion. Contact project owner';
    if (['INVALID_MANUAL_REVIEW_POLICY', 'TECHNICAL_REVIEW_BINDING_INVALID', 'HISTORY_FIELD_UNAVAILABLE'].includes(error.code))
      return 'Check manual review policy and evidence with project owner';
    throw error;
  }
}

function taskFacts(store, task, view, actor, context, profile) {
  const checkpoint = progress(store, task, context);
  const summary = summarizeTask(task, actor?.sessionUuid, checkpoint);
  const status = assignmentStatus(task, view.now);
  const assignment = status.state;
  const selected = assignment === 'expired' && actor && view.allowed
    ? store.nextTask({ actor, includeExpired: true, ...(task.role ? { role: task.role } : {}) }) : null;
  const ids = dependencyIds(task.dependencies);
  const dependencies = ids === null ? [{ state: 'unknown', reason: 'invalid dependency list' }] : ids.map(id => {
    const other = view.byId.get(id);
    return { id, state: other?.state ?? 'unknown', holder: uuid(other?.assignment?.holder) ?? null,
      assignment: other ? lease(other, view.now) : 'unknown' };
  });
  const reason = assignment !== 'expired' ? assignment
    : ['cancelled', 'completed', 'awaiting_author'].includes(task.state) ? task.state
    : !actor ? 'identity required'
    : !view.allowed ? 'policy denied' : selected?.id === task.id ? null
      : view.roles.has(task.role) && uncertainPeer(task, view.tasks, view.now)
        ? 'ROLE_OCCUPANCY_UNKNOWN: another assignment has incomplete identity or lease'
      : !canAllocateAssignment(task) || !hasRevisionRoom(task, 'assign') ? 'assignment or revision exhausted'
      : task.blocker || task.state === 'blocked' ? 'blocked' : dependencies.some(x => x.state !== 'completed')
        ? 'dependencies pending' : 'not selected by Store (state, fence, role or resource)';
  const takeover = { basis: 'task next', available: reason === null, reason };
  if (reason === 'blocked' || reason === 'dependencies pending')
    takeover.explicit = 'Not recommended by task next. Explicit task takeover may still pass Store checks.';
  const role = view.roles.get(task.role);
  const review = task.currentTechnicalReview;
  const update = summary.nextUpdate;
  // This is the destination of the hint displayed in other views.
  if (update) delete update.see;
  const lastNote = briefNote(task.comments, task.nextUpdate, update);
  return {
    ok: true, scope: 'task', id: task.id, revision: task.revision, state: task.state,
    run: operation(task, view, actor), externalProcesses: 'unknown', activity: 'unknown',
    restrictions: role?.instructions ?? null, blocker: task.blocker, nextAction: task.nextAction || null,
    ...(update && { nextUpdate: update }),
    progress: checkpoint, lastConfirmed: summary.lastConfirmed,
    lastVerified: task.lastVerified, evidence: task.evidence,
    currentTechnicalReview: review ? { decision: review.decision, rationale: review.rationale,
      ...(review.decision === 'accepted' && { reviewRef: review.ref }) } : null,
    assignment, assignmentStatus: status, generation: task.assignmentGeneration, assignmentId: task.assignment?.id ?? null,
    holder: uuid(task.assignment?.holder) ? task.assignment.holder : null, expiresAt: task.assignment?.expiresAt ?? null,
    takeover, role: task.role, dependencies,
    criterion: task.acceptance?.criterion, resource: task.resource,
    questions: summary.unresolvedQuestions, title: task.title, source: task.source,
    lastNote, receipt: task.run?.inspection?.receiptRef ?? task.run?.receiptRef ?? task.runHistory?.at?.(-1)?.receiptRef,
    verification: verificationAdvice(task, view, actor, profile, summary.unresolvedQuestions, dependencies),
    ...(isManualCriterion(task.acceptance?.criterion) && !terminal(task) &&
      { reviewers: reviewCoverage(view.reviewers, task).coverage }),
  };
}

function compactTask(facts, fits, writeDetail) {
  if (fits(facts)) return facts;
  const access = noteAccess(facts);
  const result = { ok: true, scope: 'task', id: facts.id, revision: facts.revision, state: facts.state,
    run: facts.run, externalProcesses: 'unknown', activity: 'unknown', omitted: true,
    detail: 'details:00000000-0000-0000-0000-000000000000',
    ...(facts.directives && { directives: compact(facts.directives) }),
    ...(facts.queue && { queue: { more: 'resource list' } }),
    ...(facts.addressed && { addressed: { count: facts.addressed.count, seq: facts.addressed.seq, seeDetail: true } }),
    restrictions: { seeDetail: true }, blocker: { seeDetail: true }, nextAction: { seeDetail: true },
    ...(access.short && { nextUpdate: access.short }),
    progress: { seeDetail: true }, assignment: facts.assignment, assignmentStatus: facts.assignmentStatus,
    expiresAt: facts.expiresAt, ...(facts.holder && { holder: { sessionUuid: facts.holder.sessionUuid } }) };
  if (!fits(result)) {
    const fallback = { ok: true, scope: 'task', omitted: true,
      warning: 'Identifiers exceed budget. Do not start. Read details first.', detail: result.detail };
    for (const key of ['directives', 'addressed', 'queue', 'assignmentStatus', 'nextUpdate', 'holder', 'assignment', 'expiresAt', 'activity']) {
      if (result[key] != null && fits({ ...fallback, [key]: result[key] })) fallback[key] = result[key];
    }
    requireValue(fits(fallback), 'BRIEF_TOO_LARGE', 'Do not start. Shorten the RPC ID or use task show.');
    fallback.detail = writeDetail(access.detail());
    return fallback;
  }
  const add = (key, value) => {
    if (!fits({ ...result, [key]: value })) return false;
    result[key] = value;
    return true;
  };
  const missing = {};
  if (facts.directives && !add('directives', facts.directives)) missing.directives = facts.directives;
  if (facts.queue && !add('queue', facts.queue)) missing.queue = facts.queue;
  if (facts.addressed && !add('addressed', facts.addressed)) missing.addressed = facts.addressed;
  // Keep the actionable check alongside the run and the three detail
  // markers before spending spare bytes on potentially long notes.
  if (!add('verification', facts.verification)) missing.verification = facts.verification;
  if (facts.reviewers && !add('reviewers', facts.reviewers)) missing.reviewers = facts.reviewers;
  if (access.hint && !add('nextUpdate', access.hint)) {
    missing.nextUpdate = facts.nextUpdate;
    add('nextUpdate', { ...access.hint, excerpt: shortenUtf8(access.hint.excerpt, 64), seeDetail: true });
  }
  for (const key of ['restrictions', 'blocker', 'nextAction']) {
    const value = facts[key];
    if (!add(key, value)) {
      missing[key] = value;
      if (typeof value === 'string') add(key, { excerpt: shortenUtf8(value, 160), seeDetail: true });
    }
  }
  const review = facts.currentTechnicalReview;
  if (review && !add('currentTechnicalReview', review)) {
    missing.currentTechnicalReview = review;
    const decision = { decision: review.decision, seeDetail: true };
    if (!review.reviewRef || !add('currentTechnicalReview', { ...decision, reviewRef: review.reviewRef }))
      add('currentTechnicalReview', decision);
  }
  if (!add('progress', facts.progress)) {
    missing.progress = facts.progress;
    if (facts.progress.text) {
      const { text, evidence, previousNextAction, previousPlanSource, ...origin } = facts.progress;
      if (!add('progress', { ...origin, text, seeDetail: true }))
        add('progress', { ...origin, excerpt: shortenUtf8(text, 120), seeDetail: true });
    }
  }
  for (const key of ['lastConfirmed', 'lastVerified', 'assignment', 'holder', 'takeover', 'generation',
    'assignmentId', 'role', 'dependencies', 'criterion', 'resource', 'questions', 'evidence', 'expiresAt',
    'title', 'source', 'receipt', 'lastNote']) {
    if (!add(key, facts[key])) {
      missing[key] = facts[key];
      if (key === 'holder' && facts.holder) add(key, { sessionUuid: facts.holder.sessionUuid });
    }
  }
  // Keep the referenced note ahead of long restrictions and progress.
  result.detail = writeDetail(access.detail(missing));
  return result;
}

// Only narrow Store's candidate set. Store still checks expiry, occupancy,
// dependencies, fences, policy and any reconciliation exception itself.
function recommendations(store, view, actor, excluded, context) {
  if (!view.allowed) return [];
  const tasks = [];
  let roles = [...new Set(view.tasks.filter(task => isRoleId(task.role) && lease(task, view.now) === 'expired')
    .map(task => task.role))];
  while (roles.length) {
    requireExecutionBudget(context);
    const { candidates } = store.getRoleContext(roles.splice(0, 1000), { actor, includeExpired: true });
    for (const { task, roleId } of candidates) if (task) {
      excluded.add(task.id);
      tasks.push(task);
      roles.push(roleId);
    }
  }
  if (view.tasks.some(task => !isRoleId(task.role) && lease(task, view.now) === 'expired')) {
    for (;;) {
      requireExecutionBudget(context);
      const task = store.nextTask({ actor, includeExpired: true });
      if (!task) break;
      excluded.add(task.id);
      tasks.push(task);
    }
  }
  return tasks;
}

// Keep both pending IDs inline before falling back to details. The caller's
// budget includes the actual continuation and, for MCP, the escaped envelope.
function pendingPage(result, row, nextOffset, fits) {
  const item = { id: row.id, omitted: true, assignment: row.assignment, assignmentStatus: row.assignmentStatus,
    run: row.run, state: row.state, directives: row.directives, action: row.action };
  if (row.addressed) item.addressed = { count: row.addressed.count, more: 'handoff inbox' };
  const page = { ...result, more: 'brief --task ID', items: [item], shown: 1, nextOffset };
  if (fits(page)) return page;

  // The status already carries the lease state. Never shorten either ID,
  // the work observation, a stop directive or the no-restart warning.
  delete item.assignment;
  delete item.state;
  if (page.reviewers?.live === 0)
    page.reviewers = { live: 0, warning: 'No independent reviewer on a live lease.' };
  if (fits(page)) return page;
  delete page.more;
  if (fits(page)) return page;
  item.run = { ...row.run, action: 'No restart. See task.' };
  if (fits(page)) return page;
  item.run.action = 'No restart.';
  return fits(page) ? page : null;
}

function listBrief(store, view, input, scope, actor, fits, excluded, context, writeDetail) {
  const role = view.roles.get(input.role);
  const takeover = scope === 'takeovers';
  const inbox = addresses(store.handoffs());
  const tasks = takeover ? recommendations(store, view, actor, excluded, context)
    : view.tasks.filter(task => (!input.role || task.role === input.role)
      && (!input.me || uuid(task.assignment?.holder) && uuid(task.assignment.holder) === uuid(actor))
      && (!['completed', 'cancelled'].includes(task.state) || pending(task)));
  requireValue(!input.role || role || tasks.length, 'ROLE_NOT_FOUND', 'No matching role.');
  const rank = task => roleRank(view.roles.get(task.role));
  // A settled run must never push a pending run off the first page.
  tasks.sort((a, b) => Number(Boolean(pending(b))) - Number(Boolean(pending(a)))
    || recentFirst(view.now, a, b)
    || Number(Boolean(b.run)) - Number(Boolean(a.run))
    || rank(a) - rank(b) || a.priority - b.priority || Number(!!a.blocker) - Number(!!b.blocker)
    || Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)));
  const offset = input.offset ?? 0;
  // Bind the page to the selected store and its journal origin. Hash rows
  // incrementally so a replacement with matching counters cannot splice data.
  const hash = createHash('sha256').update(JSON.stringify([view.projectId, view.root, view.dbPath,
    store.events({ limit: 1 }).items[0]?.details?.requestId, scope, input.role,
    actor?.sessionUuid, role, view.goal, view.currentPriority, view.reviewers.roleBased,
    // Bind configured grants, never time-dependent coverage. Expiration can
    // change advice without changing any row in the selected queue.
    view.reviewers.policy]));
  // Any selected row can lead a later page. The role projection omits
  // comments and review data, even when two forks share all counters.
  let leading;
  const updates = new Map();
  const page = tasks.slice(offset, offset + 100);
  const visible = new Set(page);
  for (const task of tasks) {
    requireExecutionBudget(context);
    hash.update(JSON.stringify(pageTask(task)));
    if (inbox.has(task.id)) hash.update(JSON.stringify(inbox.get(task.id)));
    // Takeover candidates already include the full card. Expiry that adds
    // a candidate changes the ordered list itself.
    if (takeover) continue;
    const full = store.getTask(task.id);
    requireValue(full.revision === task.revision && full.assignmentGeneration === task.assignmentGeneration &&
      full.assignment?.id === task.assignment?.id, 'BRIEF_STALE', 'Task changed. Refresh the brief.');
    hash.update(JSON.stringify([full.comments, full.currentTechnicalReview, full.acceptance?.criterion]));
    if (task === tasks[offset]) {
      leading = { questions: summarizeTask(full, actor?.sessionUuid).unresolvedQuestions.count };
      if (scope !== 'project') {
        leading.progress = progress(store, full, context);
        leading.criterion = full.acceptance?.criterion;
        if (isManualCriterion(leading.criterion) && !terminal(full))
          leading.reviewers = reviewCoverage(view.reviewers, full).coverage;
      }
    }
    if (visible.has(task)) {
      const update = nextUpdate(full, task === page[0] ? leading.progress : undefined);
      if (update) updates.set(task.id, update);
    }
    // A renewal during this read can change both the checkpoint and --next.
    // Keep those observations together without changing the order.
    if (task.assignment?.renewalNumber !== full.assignment?.renewalNumber) {
      task.assignment = full.assignment;
      task.nextAction = full.nextAction;
    }
  }
  const orders = store.directives();
  const directives = overview(orders, actor, tasks, input);
  if (orders.length) hash.update(JSON.stringify(orders));
  const snapshot = hash.digest('hex');
  requireValue(offset <= tasks.length && (!input.snapshot || input.snapshot === snapshot),
    'BRIEF_STALE', 'The selection changed. Restart without offset and snapshot.');
  const result = { ok: true, scope, total: tasks.length, shown: 0, snapshot, nextOffset: offset,
    items: [], activity: 'unknown', externalProcesses: 'unknown', more: 'brief --task ID before acting' };
  if (scope === 'project') {
    result.reviewers = reviewCoverage(view.reviewers).coverage;
    result.blocked = tasks.filter(task => task.blocker).length;
    result.expired = tasks.filter(task => lease(task, view.now) === 'expired').length;
    for (const key of ['goal', 'currentPriority']) {
      const field = view[key];
      result[key] = typeof field === 'string' && field.trim() ? field : field == null ? null : 'invalid';
      if (Buffer.byteLength(JSON.stringify(result[key])) > 240) result[key] = { omitted: true, see: 'project profile' };
    }
  }
  if (scope === 'role') {
    result.role = input.role;
    result.restrictions = role?.instructions ?? null;
    result.duties = role?.description ?? role?.title ?? null;
    if (!fits({ ...result, reserve: 'x'.repeat(540) })) {
      if (result.restrictions) result.restrictions = { omitted: true, see: 'role show ROLE / shift_roles_show view=instructions' };
      result.duties = shortenUtf8(result.duties, 120);
    }
  }
  if (input.me) result.sessionUuid = actor.sessionUuid;
  if (view.queue) result.queue = fits({ ...result, queue: view.queue, reserve: 'x'.repeat(360) })
    ? view.queue : { more: 'resource list' };
  if (directives) result.directives = fits({ ...result, directives, reserve: 'x'.repeat(360) })
    ? directives : compact(directives);
  for (const task of page) {
    const status = assignmentStatus(task, view.now);
    const row = { id: task.id, priority: task.priority, role: task.role, assignment: status.state, assignmentStatus: status,
      run: operation(task, view, actor), blocker: task.blocker, nextAction: task.nextAction || null,
      state: task.state, holder: task.assignment?.holder?.name ?? null, title: shortenUtf8(task.title, 100) };
    if (uuid(task.assignment?.holder)) row.holderId = uuid(task.assignment.holder);
    else row.holder = null;
    if (row.title !== task.title) row.omitted = true;
    const incoming = notice(inbox.get(task.id), task.id, task.assignment?.id);
    if (incoming) row.addressed = incoming;
    const info = taskNotice(orders, actor, task);
    if (info) row.directives = compact(info);
    const update = takeover ? nextUpdate(task) : updates.get(task.id);
    if (update) row.nextUpdate = update;
    if (takeover) row.action = 'task takeover';
    if (scope === 'project') {
      // Keep several lines of work visible even when the first task has a long history.
      for (const key of ['blocker', 'nextAction']) {
        if (typeof row[key] === 'string' && Buffer.byteLength(row[key]) > 140) {
          row[key] = { excerpt: shortenUtf8(row[key], 140), seeTask: true };
          row.omitted = true;
        }
      }
    }
    if (!takeover && result.shown === 0) Object.assign(row, leading);
    const next = offset + result.shown + 1;
    const canAdd = item => fits({ ...result, items: [...result.items, item], shown: result.shown + 1,
      nextOffset: next === tasks.length ? null : next });
    if (!canAdd(row)) {
      if (result.shown) break;
      const full = { ...row };
      row.omitted = true;
      for (const key of ['criterion', 'questions', 'progress', 'title', 'nextAction', 'nextUpdate', 'blocker', 'holder', 'holderId', 'role', 'reviewers']) {
        if (canAdd(row)) break;
        if (row[key] == null) continue;
        if (key === 'nextUpdate') {
          row.nextUpdate = { seeTask: true, warning: row.nextUpdate.warning };
          if (canAdd(row)) break;
          // A plan whose warning no longer fits must not look actionable.
          row.nextAction = { seeTask: true };
        }
        row[key] = key === 'blocker' || key === 'nextAction' ? { seeTask: true } : undefined;
      }
      // Even two valid identifiers can exceed the nested MCP budget. Size
      // the complete one-item page before publishing a single detail.
      if (!canAdd(row)) {
        if (row.run?.pending) {
          const inline = pendingPage(result, row, next === tasks.length ? null : next, fits);
          if (inline) return inline;
        }
        const item = { id: task.id, omitted: true, detail: 'details:00000000-0000-0000-0000-000000000000',
          run: row.run?.pending ? { pending: true, state: row.run.state, action: 'No restart. Read details first.' }
            : undefined };
        if (row.directives) item.directives = row.directives;
        if (row.addressed) item.addressed = { count: row.addressed.count, seeDetail: true };
        if (!canAdd(item)) delete item.id;
        requireValue(canAdd(item), 'BRIEF_TOO_LARGE', 'Do not start. Shorten the RPC ID or use task show.');
        if (canAdd({ ...item, assignmentStatus: status })) item.assignmentStatus = status;
        item.detail = writeDetail(full);
        return { ...result, items: [item], shown: 1, nextOffset: next === tasks.length ? null : next };
      }
    }
    result.items.push(row);
    result.shown++;
    result.nextOffset = next;
  }
  if (result.nextOffset === tasks.length) result.nextOffset = null;
  requireValue(fits(result), 'BRIEF_TOO_LARGE', 'Complete identifiers do not fit. Use task list.');
  return result;
}

export { readBrief } from './workers/memory-view.mjs';
export function baseBrief(profile, input, actor, context, fits) {
  const scope = briefScope(input, actor);
  const registry = validateRoleRegistry(profile.roles ?? []);
  const excluded = new Set();
  const options = taskStoreOptions(profile);
  const store = openStore({ ...options, operationContext: context, initialize: false,
    readOnly: true, rolePolicies: Object.fromEntries(registry.map(role => [role.id, role])),
    authorize: arg => arg.action === 'takeover' && !excluded.has(arg.task.id)
      && (!input.task || arg.task.id === input.task) && authorizeTaskOperation(profile, arg) });
  try {
    return store.readSnapshot(() => {
      const { tasks, observedAt, rolePolicy } = store.getRoleContext([]);
      const roles = rolePolicy.header ? rolePolicy.roles : registry;
      const view = { projectId: profile.projectId, root: profile.root, dbPath: options.dbPath, tasks, now: Date.parse(observedAt),
        roles: new Map(roles.map(role => [role.id, role])), byId: new Map(tasks.map(task => [task.id, task])),
        allowed: authorizeTaskOperation(profile, { action: 'takeover' }) === true,
        goal: profile.goal, currentPriority: profile.currentPriority };
      view.reviewers = reviewerPool(profile, view);
      view.matchesSubmission = record => store.matchesSubmission(record);
      if (options.retainReviewerDecision) view.retained = record => reviewAdvice(store.reviewProof(record),
        view.roles, profile.acceptance.manualReviewerRoleIds, (id, seat) => isManualReviewer(profile, id, seat));
      view.queue = store.personalQueue?.(actor, view.now);
      if (scope !== 'task') return listBrief(store, view, input, scope, actor, fits, excluded, context,
        detailWriter(profile, { operationContext: context }));
      requireValue(view.byId.has(input.task), 'TASK_NOT_FOUND', 'Task not found.');
      const task = store.getTask(input.task);
      requireValue(view.byId.get(task.id)?.revision === task.revision &&
        view.byId.get(task.id)?.assignment?.renewalNumber === task.assignment?.renewalNumber, 'BRIEF_STALE', 'Refresh the task brief.');
      const facts = taskFacts(store, task, view, actor, context, profile);
      if (view.queue) facts.queue = view.queue;
      const incoming = notice(addresses(store.handoffs()).get(task.id), task.id, task.assignment?.id);
      if (incoming) facts.addressed = incoming;
      const info = taskNotice(store.directives(), actor, task);
      if (info) facts.directives = info;
      const knowledge = profile.knowledge?.enabled === true
        ? createRequire(import.meta.url)('./workers/hint-delivery.mjs') : null;
      const hints = knowledge?.candidates(profile, task);
      const result = compactTask(facts, fits, detailWriter(profile, { operationContext: context }));
      return hints?.length ? knowledge.deliver(profile, actor, task.id, hints, result, fits) : result;
    });
  } finally { store.close(); }
}
