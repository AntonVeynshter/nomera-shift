// Read-only evidence. Keep observation, gates and transport rendering separate.
import { createRequire } from 'node:module';
import { leaseFacts, holderUuid } from '../roles.mjs';
import { fail } from '../errors.mjs';
import { stopped } from './directive-view.mjs';
import { counters, observations } from './stall-samples.mjs';
const load = createRequire(import.meta.url);
const defaults = { renewals: 4, errors: 3, returns: 2, hours: 8 };
function settings(p) {
    const values = { ...defaults, ...p.stalls };
    if (p.stalls !== undefined && (!p.stalls || typeof p.stalls !== 'object' || Array.isArray(p.stalls) ||
        Object.keys(values).some(key => !Object.hasOwn(defaults, key)) ||
        Object.values(values).some(n => !Number.isSafeInteger(n) || n < 1))) {
        fail('INSPECTION_INPUT', 'Use positive integer stalls thresholds for renewals, errors, returns and hours.');
    }
    return values;
}
function history(store, t) {
    const page = store.events({ taskId: t.id, beforeSeq: null, limit: 128 });
    let returned = 0, last;
    let start, complete = !page.hasMore;
    for (const e of page.items) {
        if (['reopen', 'create'].includes(e.action) || e.details.stateAfter === 'completed') {
            start = e.at;
            complete = true;
            break;
        }
        const decision = e.action === 'technical_review'
            ? e.details.technicalReview?.decision
            : e.action === 'author_acceptance' ? e.details.decision : undefined;
        if (decision === 'rejected') {
            last ??= { seq: e.seq, at: e.at };
            returned++;
        }
    }
    return { returned, last, start: start ?? (complete ? t.createdAt : undefined), complete };
}
function reviewNote(store, t) {
    const marker = t.comments?.findLast(c => c.kind === 'note' && /^#review\b/i.test(c.text));
    if (!marker || !('id' in marker))
        return;
    // The journal order distinguishes a request and its response even at
    // identical timestamps. Reopening retains old comments on the card.
    const page = store.events({ taskId: t.id, beforeSeq: null, limit: 128 });
    for (const e of page.items) {
        if (['reopen', 'technical_review', 'technical_acceptance', 'author_acceptance'].includes(e.action))
            return;
        if (e.action === 'comment' && e.details.commentId === marker.id)
            return { status: 'waiting-review', requestedAt: e.at, seq: e.seq };
    }
    if (page.hasMore)
        return { status: 'unknown', history: 'review request outside last 128 events' };
}
const pending = (t) => t.run && !['completed', 'failed'].includes(t.run.state ?? '');
function directWait(t, v, actor) {
    if (pending(t))
        return {
            status: t.run?.state === 'running' ? 'operation-running' : 'operation-unknown',
            run: t.run?.runId, linkedAt: t.run?.linkedAt, noRestart: true,
        };
    if (['completed', 'cancelled'].includes(t.state))
        return { status: 'no-work' };
    if (stopped(v.orders, actor, t) || stopped(v.orders, t.assignment?.holder, t))
        return { status: 'directive-stop' };
    if (t.state === 'awaiting_author')
        return { status: 'waiting-owner' };
    const review = reviewNote(v.store, t);
    if (review)
        return review;
    const question = t.comments?.find(c => c.kind === 'question' && !('resolved' in c && c.resolved === true));
    if (question)
        return { status: 'waiting-answer', askedAt: question.createdAt };
    if (t.state === 'waiting')
        return { status: 'waiting-unknown' };
    const occupant = t.resource && v.resources.get(t.resource);
    if (occupant && occupant.id !== t.id)
        return { status: 'waiting-resource', resource: t.resource, heldByTask: occupant.id };
}
function gate(t, v, actor) {
    const direct = directWait(t, v, actor);
    if (direct)
        return direct;
    const { dependencyIds } = load('../dependency-ids.mjs');
    const ids = dependencyIds(t.dependencies);
    if (!ids)
        return { status: 'unknown' };
    let waiting;
    for (const id of ids) {
        const d = v.byId.get(id);
        if (!d || d.state === 'cancelled')
            return { status: 'dependency-unknown', dependency: id };
        if (d.state === 'completed')
            continue;
        const lease = leaseFacts(d, v.now).state;
        if (['expired', 'unassigned'].includes(lease) && !pending(d) && d.state !== 'awaiting_author') {
            const cause = directWait(v.store.getTask(id), v, d.assignment?.holder);
            if (!cause)
                return { status: 'waiting-dependency', dependency: id, projectIssue: 'no-live-holder', lease };
        }
        waiting ??= id;
    }
    if (waiting)
        return { status: 'waiting-dependency', dependency: waiting };
}
function resources(tasks, now) {
    const { holdsResource } = load('../roles.mjs');
    const result = new Map();
    for (const t of tasks)
        if (t.resource && holdsResource(t, now))
            result.set(t.resource, t);
    return result;
}
function evidence(store, t, v, actor, limits, lookup) {
    const hold = gate(t, v, actor);
    const base = { id: t.id, revision: t.revision, state: t.state, at: t.updatedAt };
    if (hold)
        return { ...base, ...hold, attention: 'projectIssue' in hold && Boolean(hold.projectIssue) };
    const lease = leaseFacts(t, v.now).state;
    const { plan, hit } = counters(t, lookup(t));
    const h = history(store, t);
    const hours = Math.floor((v.now - Date.parse(h.start ?? '')) / 3600000);
    const expired = t.state === 'in_progress' && lease === 'expired';
    const repeat = !t.blocker && plan && plan.count >= limits.renewals;
    const error = hit && hit.count >= limits.errors;
    const returns = h.last && h.returned >= limits.returns;
    const attention = Boolean(expired || repeat || error || returns);
    const status = expired ? 'expired-in-progress' : attention ? 'repeat' :
        t.blocker ? 'blocked' : lease === 'unassigned' && t.state === 'open' ? 'unassigned' : 'unknown';
    return { ...base, status, attention, lease,
        ...(expired && { expiredAt: t.assignment?.expiresAt }),
        ...(hours >= limits.hours && { hoursWithoutAcceptance: hours, since: h.start }),
        ...(repeat && { sameNext: { count: plan.count, since: plan.since, at: plan.at, request: plan.request } }),
        ...(error && { sameError: { count: hit.count, since: hit.since, at: hit.at, seq: hit.seq } }),
        ...(returns && { returns: { count: h.returned, ...h.last } }),
        ...(!h.complete && { history: 'partial, last 128 events' }),
        ...(t.assignment?.renewalNumber && !plan ? { renewalHistory: 'unknown' } : {}),
    };
}
export function projectStalls(p, ctx) {
    const { digest, stale, bounded } = load('../inspection.mjs');
    const limits = settings(p);
    const { view, rows } = ctx.store.readSnapshot(() => {
        const view = ctx.view();
        const index = { ...view, store: ctx.store, resources: resources(view.tasks, view.now) };
        const rows = observations(p, lookup => view.tasks.filter(view.selected).map(t => {
            ctx.tick();
            const card = pending(t) || ['completed', 'cancelled', 'awaiting_author'].includes(t.state) ? t : view.full(t);
            return { card, facts: evidence(ctx.store, card, index, ctx.actor, limits, lookup) };
        }));
        return { view, rows };
    });
    rows.sort((a, b) => Number(b.facts.attention) - Number(a.facts.attention) ||
        Number(a.facts.status === 'no-work') - Number(b.facts.status === 'no-work') ||
        Buffer.compare(Buffer.from(a.card.id), Buffer.from(b.card.id)));
    const snapshot = digest([limits, view.directives, rows.map(r => r.facts)]);
    stale(!ctx.page || ctx.page[0] === snapshot);
    const header = { ok: true, observedAt: view.observedAt, selected: rows.length,
        attention: rows.filter(r => r.facts.attention).length,
        ...(view.directives && { directives: view.directives }),
        note: rows.length ? 'Unknown means insufficient evidence. Outside work is invisible. See task show or history.'
            : 'No matching work recorded. Outside work is invisible.' };
    return bounded(ctx, () => header, ctx.page?.[1] ?? 0, rows.length, i => {
        const { card, facts } = rows[i];
        return note => ({ ...facts, ...(typeof card.blocker === 'string' && { blocker: note(card.blocker) }),
            ...('sameNext' in facts && { next: note(card.nextAction) }) });
    }, i => i === rows.length ? {} : { page: ctx.cursor.encode('page', [snapshot, i]), remaining: rows.length - i });
}
// A fresh successful call can get advice. Never modify a receipt or a replay.
export function repeatAdvice(p, store, actor, t, orders, observed) {
    if (holderUuid(t.assignment?.holder) !== holderUuid(actor) || leaseFacts(t, Date.now()).state !== 'live')
        return;
    const limits = settings(p);
    const { plan, hit } = observed ?? observations(p, lookup => counters(t, lookup(t)));
    const repeated = hit && hit.count >= limits.errors ? { error: hit.count, seq: hit.seq } :
        !t.blocker && plan && plan.count >= limits.renewals ? { sameNext: plan.count, since: plan.since } : undefined;
    const h = repeated ? undefined : history(store, t);
    const fact = repeated ?? (h && h.returned >= limits.returns && h.last ? { returns: h.returned, seq: h.last.seq } : undefined);
    if (!fact)
        return;
    const now = Date.now();
    const tasks = store.getRoleContext([]).tasks;
    if (gate(t, { now, orders, store, byId: new Map(tasks.map(c => [c.id, c])), resources: resources(tasks, now) }, actor))
        return;
    return { ...fact, consider: 'Change approach, check knowledge hints, ask for help or arrange release.' };
}
