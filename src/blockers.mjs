import { projectStalls } from './workers/stalls.mjs';
import { stopped } from './workers/directive-view.mjs';
import { addresses } from './workers/addresses.mjs';
import { canRecordContinuation, roleJoinClaimInput } from './roles.mjs';
import { independentReviewPolicy } from './manual-review-policy.mjs';
import { summarizeTask } from './format.mjs';
import { assignmentLimitAdvice, bounded, digest, inspect, ownership, pageTask, pending, runInfo, stale, terminal, uuid } from './inspection.mjs';
import { dependencyGraph } from './dependency-graph.mjs';

// Each suggestion is advisory. Ask M03 about the actor, including its
// continuation rules. Never infer admission from the dependency graph.
function advise(ctx, view, graph) {
  const advice = new Map();
  if (!ctx.actor || !graph.complete || !graph.rows.length) return advice;
  const roles = [...new Set(graph.rows.map(r => r.task?.role).filter(Boolean))];
  const options = { actor: ctx.actor, includeExpired: true, continuationInput: roleJoinClaimInput() };
  const retain = task => {
    if (!task) return;
    const t = view.byId.get(task.id);
    stale(t && task.revision === t.revision && task.assignment?.renewalNumber === t.assignment?.renewalNumber);
    if (t.assignment === null) advice.set(t.id, 'Store candidate: conditional claim');
    else if (view.lease(t).state === 'expired') advice.set(t.id, 'Store candidate: conditional takeover');
  };
  const global = ctx.store.nextTask({ actor: ctx.actor, includeExpired: true });
  retain(global);
  const own = graph.rows.some(r => uuid(r.task?.assignment?.holder) === uuid(ctx.actor));
  if (roles.length || own) {
    for (let offset = 0; offset < Math.max(1, roles.length); offset += 1000) {
      ctx.tick();
      const result = ctx.store.getRoleContext(roles.slice(offset, offset + 1000), options);
      for (const { task } of result.candidates) retain(task);
      const admitted = new Set(result.continuationAdmission?.taskIds);
      for (const task of result.tasks) {
        if (!admitted.has(task.id) || !canRecordContinuation(task)) continue;
        const current = view.byId.get(task.id);
        stale(current?.revision === task.revision && current.assignment?.id === task.assignment.id &&
          current.assignment?.renewalNumber === task.assignment.renewalNumber);
        advice.set(task.id, 'Store continuation');
      }
    }
  }
  return advice;
}

function direction(row, view, graph, advice, actor) {
  const t = row.task;
  if (pending(t)) return runInfo(t, view, actor).action;
  if (t && stopped(view.orders, actor, t)) return 'Paused by directive. Check task brief.';
  if (!t || row.cycleTo || row.reasons.includes('unknown prerequisite')) return 'Check missing data or cycle';
  const limit = assignmentLimitAdvice(t, view.now);
  if (limit) return limit;
  if (row.holdsFor && view.lease(t).state === 'unknown') return 'Check resource custody with coordinator';
  if (t.state === 'cancelled') return 'Review dependency on cancelled task';
  if (t.state === 'awaiting_author') return 'Request author decision';
  if (t.run?.state === 'failed') return 'Inspect failed operation';
  if (t.blocker || t.state === 'blocked') return 'Resolve recorded blocker';
  if (row.unmet.length) return 'Complete prerequisites';
  if (row.waitsFor) return 'Check existing resource custody';
  if (t.state === 'waiting') return 'Check recorded wait';
  if (!graph.complete) return 'Check incomplete graph before acting';
  const lease = view.lease(t);
  if (t.assignment && (lease.state === 'unknown' || (lease.state === 'live' && t.assignment.id == null)))
    return 'Check assignment with coordinator';
  if (lease.state === 'live' && lease.sessionUuid !== uuid(actor)) return 'Coordinate with holder';
  if (terminal(t)) return 'Check terminal record';
  return advice.get(t.id) ?? 'Candidate only: check task next, authority, role and resource';
}

function summary(ctx, view, graph, advice) {
  const { rows, complete } = graph;
  for (const row of rows) row.action = direction(row, view, graph, advice, ctx.actor);
  const target = view.byId.get(ctx.input.task);
  const header = { ok: true, ...(view.directives && { directives: view.directives }), observedAt: view.observedAt, roots: graph.roots.length, causesOrWork: rows.length,
    targetState: target?.state, order: 'Role criticality, priority, distinct impact, ID',
    counts: complete ? 'In scope: affected transitively / relieved of last dependency only. No launch grant.'
      : 'Incomplete graph. Impact and readiness unknown.',
    details: 'task show ID. External activity unknown.' };
  const retained = rows.find(row => row.holdsFor && pending(row.task)) ?? rows.find(row => pending(row.task));
  const operation = retained && { task: retained.id, ...runInfo(retained.task, view, ctx.actor) };
  if (operation && !complete && retained.holdsFor) {
    const path = graph.path(retained.id);
    // Keep the run visible even if the full path needs a later page.
    const route = { ...operation, resource: retained.task.resource, path };
    if (Buffer.byteLength(JSON.stringify(JSON.stringify(route))) <= 330) Object.assign(operation, route);
  }
  const parallel = rows.find((r, i) => i > 0 && advice.has(r.id) && r.action === advice.get(r.id));
  if (parallel) {
    header.parallel = { id: parallel.id, action: parallel.action };
    if (Buffer.byteLength(JSON.stringify(JSON.stringify(header.parallel))) > 180) header.parallel = 'See Store candidates on later pages';
  } else if (rows.length) header.parallel = !ctx.actor ? 'Caller required' :
    'No other confirmed recommendation. Check candidates individually.';
  if (operation && Buffer.byteLength(JSON.stringify(JSON.stringify(operation))) > 330)
    return (_next, write) => ({ ...header,
      noRestart: { action: 'Inspect retained operation first', detail: write(operation) } });
  if (operation) header.noRestart = operation;
  return () => header;
}

function project(ctx) {
  const view = ctx.view();
  const graph = dependencyGraph(view, ctx.input, ctx.tick);
  const advice = advise(ctx, view, graph);
  const { rows } = graph;
  // Sort before collecting facts so review and question counts follow
  // their own task even when priority reverses traversal order.
  rows.sort((a, b) => view.rank(a.task) - view.rank(b.task) ||
    (a.task?.priority ?? 5) - (b.task?.priority ?? 5) || b.affected - a.affected ||
    Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)));
  const origin = ctx.store.events({ limit: 1 }).items[0]?.details?.requestId;
  // Include hidden in-scope parents and external causes, but no unrelated
  // task or global Store recommendation. Lease-dependent advice is live.
  const identities = new Map();
  function observe(id) {
    const task = view.byId.get(id);
    const card = task && view.full(task);
    identities.set(id, digest([pageTask(task), view.roles.get(task?.role),
      card?.comments, card?.currentTechnicalReview, card?.acceptance?.criterion]));
    return card;
  }
  const inbox = addresses(ctx.store.handoffs());
  const causes = new Map();
  for (const [task, entries] of inbox) {
    if (!graph.scope.has(task)) continue;
    for (const d of entries) {
      if (!view.byId.get(task)?.dependencies?.includes(d.source) || view.byId.get(d.source)?.state === 'completed') continue;
      if (!causes.has(d.source)) causes.set(d.source, new Set());
      causes.get(d.source).add(d.seq);
    }
  }
  const facts = rows.map(({ id }) => {
    const card = observe(id);
    const summary = card && summarizeTask(card, uuid(ctx.actor));
    const questions = summary?.unresolvedQuestions;
    const sampled = view.byId.get(id);
    // Keep advice paired with the lease and plan sampled for this row.
    const update = sampled?.assignment?.renewalNumber === card?.assignment?.renewalNumber
      ? summary?.nextUpdate : undefined;
    const review = card?.currentTechnicalReview;
    const requiresReview = card && independentReviewPolicy(card.acceptance?.criterion) !== null;
    const checks = !card || terminal(card) ? undefined :
      review?.decision === 'rejected' ? 'Review rejected. Check current evidence.' :
        requiresReview && !review ? 'Independent review required' :
          review ? 'Recorded review: ' + review.decision + '. Recheck evidence.' :
            card.run?.state === 'completed' ? 'See task brief for checks' : undefined;
    const relevant = [...(causes.get(id) ?? [])];
    const addressed = relevant.length ? { count: relevant.length, seq: relevant[0] } : null;
    if (addressed) identities.set(id, digest([identities.get(id), relevant]));
    return { questions, checks, update, addressed };
  });
  const scope = [...graph.scope].sort();
  for (const id of scope) if (!identities.has(id)) observe(id);
  const snapshot = digest([origin, scope, view.orders, rows.map(row => row.id), [...identities]]);
  stale(!ctx.page || ctx.page[0] === snapshot);
  const headerAt = summary(ctx, view, graph, advice);
  const continuation = next => next === rows.length ? {} :
    { page: ctx.cursor.encode('page', [snapshot, next]), remaining: rows.length - next };
  return bounded(ctx, headerAt, ctx.page?.[1] ?? 0, rows.length, i => {
    const row = rows[i], task = row.task;
    const route = graph.path(row.id);
    const { questions, checks, update, addressed } = facts[i];
    return (note, limit) => {
      const short = limit <= 96;
      const path = route.length > 5 ? [route[0], ...route.slice(-2)] : route;
      const links = row.holdsFor ?? (task?.state === 'cancelled' ? row.parents : []);
      return { id: row.id, ...(addressed && { addressed: { count: addressed.count,
          seq: addressed.seq, see: 'handoff show', gateUnchanged: true } }), reasons: row.reasons, action: row.action,
        path: short && route.length > 1 ? undefined : path,
        pathOmitted: short && route.length > 1 ? route.length : route.length - path.length || undefined,
        affected: row.affected, relieved: row.relieved, cycleTo: row.cycleTo,
        ...(task && ownership(view, task)), priority: task?.priority,
        criticality: view.roles.get(task?.role)?.criticality, blocker: note(task?.blocker),
        nextNote: note(task?.nextAction), resource: task?.resource ?? undefined,
        ...(update && { nextUpdate: { ...update, excerpt: note(update.excerpt) } }),
        run: runInfo(task, view, ctx.actor), review: checks, questions: questions?.count || (questions?.coverage === 'unknown' ? 'unknown' : undefined),
        otherGatesAfterRelief: row.otherGates || undefined,
        stillWaiting: row.unmet.length || undefined, resourceWait: row.waitsFor?.[0],
        ...(links.length && { [row.holdsFor ? 'resourceWaiters' : 'reviewDependencyOn']: links.slice(0, 3),
          others: links.length > 3 ? links.length - 3 : undefined }),
        ...(short && { omitted: 'Path/title. See task show.' }), title: short ? undefined : note(task?.title) };
    };
  }, continuation);
}

export function readBlockers(...args) {
  if (args[1]?.stalls === true) return inspect('stalls', ...args, ctx => projectStalls(args[0], ctx));
  return inspect('blockers', ...args, project);
}
