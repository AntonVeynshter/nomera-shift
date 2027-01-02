import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { requireExecutionBudget } from '../execution-context.mjs';
import { check, integer, Told } from './core.mjs';
import { coordinate, once, stringKey } from './coordination.mjs';
import { editions, heads, stopped } from './directive-view.mjs';
import { advance, allQueues, booked, describe, expired, extend, front, iso, leave, loadQueue, mine, occupy, openTo, returning, save, waited } from './queue-state.mjs';
const resource = stringKey.refine(v => Buffer.byteLength(JSON.stringify(v)) <= 160);
const request = stringKey.refine(v => Buffer.byteLength(JSON.stringify(v)) <= 220);
const take = z.strictObject({ request, resource, reason: stringKey, checked: stringKey.optional(),
    back: z.iso.datetime({ offset: true }).optional() });
const release = z.strictObject({ request, resource, ticket: z.uuid() });
const renew = release.extend({ reason: stringKey.optional() });
const list = z.strictObject({ resource: resource.optional() });
const wait = z.strictObject({ resource, waitMs: integer(15000, 1) });
const rules = z.strictObject({
    names: z.array(resource).max(1024).default([]),
    leaseMs: integer(86400000, 1).default(3600000),
    offerMs: integer(3600000, 1).default(60000),
    // One turn with all its renewals. Three leases unless the owner says otherwise.
    maxMs: integer(604800000, 1).optional(),
    priority: z.array(z.strictObject({ session: z.uuid(), reason: stringKey })).max(256).default([]),
});
export const longest = (v) => Math.max(v.leaseMs, v.maxMs ?? v.leaseMs * 3);
function reserve(q, actor, input, policy, now, until) {
    check(now >= q.seen, 'CLOCK_BEHIND');
    const stale = expired(q, now);
    const first = front(q);
    if (input.checked !== undefined) {
        check(!q.owner?.run, 'OPERATION_PENDING');
        check(stale && input.checked === q.owner?.ticket, 'STALE_CHECK');
        check(!first || mine(first, actor), 'NOT_YOUR_TURN');
        q.owner = null;
    }
    else if (mine(q.owner, actor))
        return;
    const entry = q.line.find(e => mine(e, actor));
    // Asking again means being here again.
    if (entry)
        returning(entry);
    const priority = policy.priority.find(p => p.session.toLowerCase() === actor.sessionUuid.toLowerCase())?.reason;
    const candidate = entry ?? { ticket: randomUUID(), actor, since: iso(now), reason: input.reason,
        ...(priority && { priority }) };
    if (openTo(q, actor)) {
        if (q.offer !== null)
            until(q.offer);
        occupy(q, candidate, now, policy.leaseMs, longest(policy));
        until(now + policy.leaseMs);
    }
    else if (!entry) {
        check(q.line.length < 1024, 'QUEUE_FULL');
        // Equal priorities always append within their group, even on a clock tie.
        const before = priority ? q.line.findIndex(e => !e.priority && (!q.offer || e !== first)) : -1;
        if (before < 0)
            q.line.push(candidate);
        else
            q.line.splice(before, 0, candidate);
    }
    if (input.back && q.line.includes(candidate))
        returning(candidate, now, Date.parse(input.back));
}
function relinquish(q, actor, ticket, now, offerMs) {
    if (!q.owner?.task && mine(q.owner, actor) && q.owner?.ticket === ticket) {
        q.owner = null;
        return;
    }
    const entry = q.line.find(e => mine(e, actor) && e.ticket === ticket);
    check(entry, 'STALE_TICKET');
    // The next waiter became eligible at cancellation, even when the previous
    // owner expired several windows ago and still requires inspection.
    if (q.offer !== null && front(q) === entry)
        q.offerMs = offerMs;
    leave(q, entry, Math.max(now, q.seen));
}
function prolong(q, actor, input, policy, now, until) {
    check(now >= q.seen, 'CLOCK_BEHIND');
    const held = q.owner;
    check(held && mine(held, actor) && held.ticket === input.ticket, 'STALE_TICKET');
    check(!held.task, 'RENEW_THE_TASK');
    if (expired(q, now))
        throw new Told('TURN_OVER', 'This turn ended at ' + iso(held.until) + ' and cannot be renewed. Stop the work, release it, then take it again.');
    const before = held.until;
    if (!extend(q, now, policy.leaseMs, longest(policy)))
        throw new Told('TURN_LIMIT', 'This turn cannot last longer than ' + iso(held.limit) + (booked(q.line)?.back === held.limit ? ', then it is kept for ' + booked(q.line).actor.name : '') + '. Release it by ' + iso(held.until) + ', then take it again and stand in line.');
    if (before !== null)
        until(before);
    held.renewed = (held.renewed ?? 0) + 1;
    if (input.reason)
        held.reason = input.reason;
}
function line({ actor, priority, reason, since, away }) {
    return { actor, priority, reason, since, ...(away && { away: iso(away) }) };
}
export async function resourceAction(p, actor, action, data, context, fits) {
    const policy = rules.parse(p.resourceQueue ?? {});
    if (action === 'list' || action === 'wait') {
        const watching = action === 'wait' ? wait.parse(data) : null;
        const name = watching?.resource ?? list.parse(data).resource;
        const end = performance.now() + (watching?.waitMs ?? 0);
        for (;;) {
            const resources = coordinate(p, false, context, (db, now, tick) => {
                const names = name ? [name] : [...new Set([...policy.names, ...allQueues(db).map(q => q.name),
                        ...db.prepare('SELECT id FROM resources').all().map(row => String(row.id))])].sort();
                return names.map(id => {
                    tick();
                    const q = loadQueue(db, id, now, policy.offerMs);
                    const status = describe(q, actor, now);
                    if (watching)
                        return shortResource(status, item => fits({ ok: true, resources: [item] }));
                    return { ...status, ...(q.line.length && { queue: q.line.map(line) }) };
                });
            });
            const remaining = end - performance.now();
            if (!watching || resources[0]?.state !== 'queued' || remaining <= 0)
                return { resources };
            await sleep(Math.min(remaining, 200, requireExecutionBudget(context)));
        }
    }
    const again = action === 'renew' ? renew.parse(data) : undefined;
    const input = again ?? (action === 'take' ? take.parse(data) : release.parse(data));
    return coordinate(p, true, context, (db, now, tick, until) => once(db, now, actor, 'resource.' + action, input, () => {
        const q = loadQueue(db, input.resource, now, policy.offerMs);
        advance(q, now);
        if (again)
            prolong(q, actor, again, policy, now, until);
        else if ('ticket' in input)
            relinquish(q, actor, input.ticket, now, policy.offerMs);
        else {
            check(!stopped(editions(heads(db, tick), now), actor, { id: '', resource: q.name }), 'DIRECTIVE_STOP');
            const waiting = q.line.find(e => mine(e, actor));
            reserve(q, actor, input, policy, now, until);
            if (waiting && mine(q.owner, actor))
                waited(db, waiting, now);
        }
        q.seen = Math.max(q.seen, now);
        if (!q.offer)
            q.offerMs = policy.offerMs;
        const result = describe(q, actor, now);
        save(db, q);
        // Without `back` a caller that comes rarely gains little in a busy line, and nothing else would tell it.
        const hint = action === 'take' && result.state === 'queued' && !('back' in input && input.back) && !('next' in result);
        return { ...result, ...(hint && { next: 'If you leave now and return under the same ID, take again with back, the time you return. Then it is kept for you.' }), ...(action === 'release' && { released: true }) };
    }));
}
// Never fragment a mutation. Keep the ticket, exact verification fence and route first.
export function shortResource(value, fits) {
    if (fits(value))
        return value;
    const { ok, resource, state, status, position, ticket, check: verify, until, latest, renewed, confirmBy, request, replayed, released } = value;
    const small = { ok, resource, state, status, position, ticket, check: verify, until, latest, renewed, confirmBy,
        request, replayed, released, more: 'resource list' };
    if (fits(small))
        return small;
    return { ok, resource, state, ticket, position, replayed, released, more: 'resource list' };
}
