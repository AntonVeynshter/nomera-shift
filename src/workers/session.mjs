import { z } from 'zod';
import { receiptObservation } from './recovery.mjs';
import { bind, checkout } from './checkout.mjs';
import { openStore } from '../store.mjs';
import { taskStoreOptions } from '../profile-composition.mjs';
import { authorizeTaskOperation } from '../task-operations.mjs';
import { assignmentExpiryMs, leaseFacts } from '../roles.mjs';
import { check, guard, integer, taskKey } from './core.mjs';
import { coordinate, once, recalled, stringKey } from './coordination.mjs';
import { guardResourceLease, personalQueue } from './queue-state.mjs';
import { editions, heads, stopped } from './directive-view.mjs';
import { claims, guardFileLease, readClaim, seat } from './file-state.mjs';
import { intersections, masks } from './files.mjs';
const number = integer(Number.MAX_SAFE_INTEGER);
const fence = z.strictObject({
    revision: number.positive(), assignment: stringKey, generation: number.positive(), renewal: number,
});
const visit = z.strictObject({
    task: taskKey, request: stringKey,
    nextVisit: z.iso.datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value))).optional(),
});
const arrival = visit.extend({ worktree: z.string().min(1).max(1024).optional() });
const note = z.string().min(1).max(4000).refine(v => !!v.trim());
const leave = visit.extend({ fence, claim: z.uuid().optional(), mode: z.enum(['renew', 'release']), result: note, next: note, evidence: note });
function nextStep(task) {
    return task.nextAction?.trim() ? task.nextAction : 'Inspect the current task brief before resuming.';
}
function observe(t, actor, now) {
    check(['in_progress', 'waiting', 'open', 'blocked'].includes(t.state), 'TASK_FINALIZED');
    const a = t.assignment;
    check(a, 'UNASSIGNED');
    const state = leaseFacts(t, now).state;
    check(state === 'live' || state === 'expired', 'ASSIGNMENT_EXPIRY_UNKNOWN');
    check(a.holder.sessionUuid.toLowerCase() === actor.sessionUuid.toLowerCase(), 'NOT_HOLDER');
    check(a.generation === t.assignmentGeneration && a.id, 'STALE_ASSIGNMENT');
    check(Number.isSafeInteger(a.renewalNumber) && a.renewalNumber >= 0, 'RENEWAL_NUMBER_UNKNOWN');
    check(!(Date.parse(a.renewedAt ?? a.claimedAt) > now), 'CLOCK_BEHIND');
    const point = { revision: t.revision, assignment: a.id, generation: a.generation, renewal: a.renewalNumber };
    return { state, point };
}
function verifyPoint(t, point) {
    check(t.revision === point.revision, 'REVISION_CONFLICT');
    check(t.assignment?.id === point.assignment && t.assignmentGeneration === point.generation, 'STALE_ASSIGNMENT');
    check(t.assignment.renewalNumber === point.renewal, 'RENEWAL_CONFLICT');
}
function clock(db, task, now, update = false) {
    const key = 'shift.visitClock.' + task;
    const previous = db.prepare('SELECT value FROM meta WHERE key=?').get(key);
    check(!previous || Number(previous.value) <= now, 'CLOCK_BEHIND');
    if (update)
        db.prepare('INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
            .run(key, String(now));
}
// Evaluate in the writer after the native queue update, before old claims are
// removed. Never extend a file claim across a change of assignment.
function report(p, actor, data, task, state) {
    return (db, now, tick, until) => {
        clock(db, task.id, now, true);
        const pause = stopped(editions(heads(db, tick), now), actor, task);
        check(!pause || state === 'released', 'DIRECTIVE_STOP');
        const expiry = assignmentExpiryMs(task.assignment);
        const current = state === 'released' ? undefined : observe(task, actor, now);
        if (current) {
            check(current.state === 'live', 'ASSIGNMENT_EXPIRED');
            until(expiry);
        }
        if (data.worktree)
            bind(db, task, data.worktree.replaceAll('\\', '/'), true);
        const warning = data.nextVisit && current && Date.parse(data.nextVisit) > expiry ? 'RETURN_AFTER_EXPIRY' : undefined;
        const base = { state, task: task.id, fence: current?.point, expiresAt: task.assignment?.expiresAt, warning,
            run: task.run ? { id: task.run.runId, state: task.run.state } : undefined,
            blocked: task.blocker ? true : undefined, preparation: task.assignment?.preparation || undefined,
            next: nextStep(task) };
        if (state === 'released' || state === 'renewed')
            return base;
        const all = claims(db, now, tick);
        const before = readClaim(db, task.id);
        const own = before?.holder.sessionUuid.toLowerCase() === actor.sessionUuid.toLowerCase() ? before : undefined;
        const visible = all.filter(c => c.task !== task.id || c.kind === 'review');
        const shared = own ? intersections(visible, own.paths, masks(p), own.claim, tick) : [];
        const files = { count: shared.length, first: shared[0], reclaim: own && state === 'recovered' ? true : undefined,
            more: shared.length > 1 ? 'files check' : undefined };
        const value = { ...base, queue: personalQueue(db, actor, now) ?? { count: 0 }, files };
        guard(value);
        return value;
    };
}
function compact(result, fits) {
    const r = result;
    const { state, task, fence, expiresAt, warning, blocked, preparation, run, next, files, queue, request, replayed, worktreeStatus } = r;
    const main = { ok: true, state, task, fence, expiresAt, warning, blocked, preparation, run, worktreeStatus };
    const out = { ...main, next, queue, files, request, replayed };
    guard(out);
    if (fits(out))
        return out;
    const f = files;
    const detail = f ? { count: f.count, reclaim: f.reclaim, more: 'files list' } : undefined;
    const small = { ...main, next: typeof next === 'string' ? Array.from(next).slice(0, 120).join('') : undefined,
        queue, files: detail, more: 'brief --task', replayed };
    if (fits(small))
        return small;
    const safe = { ok: true, state, expiresAt, warning, blocked, preparation, replayed, worktreeStatus,
        next: typeof next === 'string' ? Array.from(next).slice(0, 48).join('') : undefined,
        queued: queue?.count, conflicts: f?.count, reclaim: f?.reclaim, more: 'brief --task, resource list, files list' };
    const short = { ...safe, fence };
    return fits(short) ? short : safe;
}
export function sessionAction(p, actor, action, input, context, fits) {
    const data = action === 'arrive' ? { ...arrival.parse(input), op: 'arrive' } : { ...leave.parse(input), op: 'leave' };
    const op = 'session.' + action;
    // Capture before shortening the visit. Even the compact form may omit the request key.
    const present = (reply) => compact('task' in reply
        ? receiptObservation(p, actor, reply, data.task, context) : reply, fits);
    const lookup = (db, now) => recalled(db, now, actor, op, data);
    if (data.op === 'arrive' && data.worktree) {
        const prior = coordinate(p, false, context, (db, now) => {
            const replay = lookup(db, now);
            if (replay)
                return replay;
            const task = seat(db, data.task);
            check(task, 'TASK_NOT_FOUND');
            observe(task, actor, now);
        });
        if (prior)
            return present(prior);
        checkout(p, context, data.worktree);
    }
    const plan = coordinate(p, true, context, (db, now, tick, until) => {
        const prior = lookup(db, now);
        if (prior)
            return { reply: prior };
        const t = seat(db, data.task);
        check(t, 'TASK_NOT_FOUND');
        clock(db, t.id, now);
        const { state, point } = observe(t, actor, now);
        if (data.op === 'leave') {
            check(state === 'live', 'ASSIGNMENT_EXPIRED');
            verifyPoint(t, data.fence);
        }
        else if (state === 'live') {
            guardFileLease(db, t);
            guardResourceLease(db, t);
            const reply = once(db, now, actor, op, data, () => report(p, actor, data, t, 'continued')(db, now, tick, until));
            return { reply };
        }
        return { point, next: nextStep(t) };
    });
    if (plan.reply)
        return present(plan.reply);
    const point = plan.point;
    const ctx = { actor, requestId: data.request, expectedRevision: point.revision, assignmentId: point.assignment,
        assignmentGeneration: point.generation, expectedRenewalNumber: point.renewal };
    let written;
    const store = openStore({
        ...taskStoreOptions(p), initialize: false, operationContext: context,
        rolePolicies: Object.fromEntries((p.roles ?? []).map(r => [r.id, r])),
        authorize: (arg) => {
            if (!['takeover', 'renew', 'release'].includes(arg.action))
                return false;
            verifyPoint(arg.task, point);
            return arg.task.assignment?.holder.sessionUuid.toLowerCase() === actor.sessionUuid.toLowerCase() &&
                authorizeTaskOperation(p, arg);
        },
        sessionCommit: (card, ...args) => {
            const [db, now] = args;
            // The native release drops the ordinary file set immediately after this callback.
            if (data.op === 'leave' && data.claim)
                check(data.mode === 'release' && readClaim(db, card.id)?.claim === data.claim, 'STALE_CLAIM');
            const state = data.op === 'leave' ? data.mode === 'release' ? 'released' : 'renewed' : 'recovered';
            const value = once(db, now, actor, op, data, () => report(p, actor, data, card, state)(...args));
            check(!value.replayed, 'REQUEST_CONFLICT');
            written = value;
        },
    });
    try {
        try {
            if (data.op === 'arrive') {
                store.takeoverTask(data.task, { reason: 'Scheduled return by the previous holder', nextAction: plan.next }, ctx);
            }
            else if (data.mode === 'renew') {
                store.renewTask(data.task, { progress: data.result, evidence: data.evidence, nextAction: data.next }, ctx);
            }
            else {
                store.releaseTask(data.task, { reason: data.result, evidence: data.evidence, nextAction: data.next }, ctx, { includeOutcome: true });
            }
        }
        catch (error) {
            // A peer may have committed between observation and native admission.
            const saved = coordinate(p, false, context, lookup);
            if (saved)
                return present(saved);
            throw error;
        }
        const result = written ?? coordinate(p, false, context, lookup);
        check(result, 'REQUEST_CONFLICT');
        return present(result);
    }
    finally {
        store.close();
    }
}
