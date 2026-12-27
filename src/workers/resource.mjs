import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { requireExecutionBudget } from '../execution-context.mjs';
import { check, integer } from './core.mjs';
import { coordinate, once, stringKey } from './coordination.mjs';
import { editions, heads, stopped } from './directive-view.mjs';
import { advance, allQueues, describe, expired, iso, loadQueue, mine, save } from './queue-state.mjs';
const resource = stringKey.refine(v => Buffer.byteLength(JSON.stringify(v)) <= 160);
const request = stringKey.refine(v => Buffer.byteLength(JSON.stringify(v)) <= 220);
const take = z.strictObject({ request, resource, reason: stringKey, checked: stringKey.optional() });
const release = z.strictObject({ request, resource, ticket: z.uuid() });
const list = z.strictObject({ resource: resource.optional() });
const wait = z.strictObject({ resource, waitMs: integer(15000, 1) });
const rules = z.strictObject({
    names: z.array(resource).max(1024).default([]),
    leaseMs: integer(86400000, 1).default(3600000),
    offerMs: integer(3600000, 1).default(60000),
    priority: z.array(z.strictObject({ session: z.uuid(), reason: stringKey })).max(256).default([]),
});
function reserve(q, actor, input, policy, now, until) {
    check(now >= q.seen, 'CLOCK_BEHIND');
    const stale = expired(q, now);
    const first = q.line[0];
    if (input.checked !== undefined) {
        check(!q.owner?.run, 'OPERATION_PENDING');
        check(stale && input.checked === q.owner?.ticket, 'STALE_CHECK');
        check(!first || mine(first, actor), 'NOT_YOUR_TURN');
        q.owner = null;
    }
    else if (mine(q.owner, actor))
        return;
    const entry = q.line.find(e => mine(e, actor));
    const priority = policy.priority.find(p => p.session.toLowerCase() === actor.sessionUuid.toLowerCase())?.reason;
    const candidate = entry ?? { ticket: randomUUID(), actor, since: iso(now), reason: input.reason,
        ...(priority && { priority }) };
    if (!q.owner && (!first || mine(first, actor))) {
        if (q.offer !== null)
            until(q.offer);
        if (first)
            q.line.shift();
        q.offer = null;
        q.owner = { ...candidate, until: now + policy.leaseMs };
        until(now + policy.leaseMs);
    }
    else if (!entry) {
        check(q.line.length < 1024, 'QUEUE_FULL');
        // Equal priorities always append within their group, even on a clock tie.
        const before = priority ? q.line.findIndex((e, i) => !e.priority && (!q.offer || i > 0)) : -1;
        if (before < 0)
            q.line.push(candidate);
        else
            q.line.splice(before, 0, candidate);
    }
}
function relinquish(q, actor, ticket, now, offerMs) {
    if (!q.owner?.task && mine(q.owner, actor) && q.owner?.ticket === ticket) {
        q.owner = null;
        return;
    }
    const i = q.line.findIndex(e => mine(e, actor) && e.ticket === ticket);
    check(i >= 0, 'STALE_TICKET');
    q.line.splice(i, 1);
    if (i === 0 && q.offer !== null) {
        // The next waiter became eligible at cancellation, even when the previous
        // owner expired several windows ago and still requires inspection.
        q.offerMs = offerMs;
        q.offer = q.line.length ? Math.max(now, q.seen) + offerMs : null;
    }
}
function line({ actor, priority, reason, since }) {
    return { actor, priority, reason, since };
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
    const input = action === 'take' ? take.parse(data) : release.parse(data);
    return coordinate(p, true, context, (db, now, tick, until) => once(db, now, actor, 'resource.' + action, input, () => {
        const q = loadQueue(db, input.resource, now, policy.offerMs);
        advance(q, now);
        if ('ticket' in input)
            relinquish(q, actor, input.ticket, now, policy.offerMs);
        else {
            check(!stopped(editions(heads(db, tick), now), actor, { id: '', resource: q.name }), 'DIRECTIVE_STOP');
            reserve(q, actor, input, policy, now, until);
        }
        q.seen = Math.max(q.seen, now);
        if (!q.offer)
            q.offerMs = policy.offerMs;
        const result = describe(q, actor, now);
        save(db, q);
        return { ...result, ...(action === 'release' && { released: true }) };
    }));
}
// Never fragment a mutation. Keep the ticket, exact verification fence and route first.
export function shortResource(value, fits) {
    if (fits(value))
        return value;
    const { ok, resource, state, status, position, ticket, check: verify, until, confirmBy, request, replayed, released } = value;
    const small = { ok, resource, state, status, position, ticket, check: verify, until, confirmBy,
        request, replayed, released, more: 'resource list' };
    if (fits(small))
        return small;
    return { ok, resource, state, ticket, position, replayed, released, more: 'resource list' };
}
