import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { check, guard, id, native, taskKey } from './core.mjs';
import { applicable, selectionSummary } from './directive-view.mjs';
const uuid = z.string().regex(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i).toLowerCase();
// Ids of the rules a person made on the page. Only the page writes them.
export const rulePrefix = 'person-rule-';
export const scope = z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('project') }),
    z.strictObject({ kind: z.literal('place'), id: taskKey }),
    z.strictObject({ kind: z.literal('agent'), id: uuid }),
    z.strictObject({ kind: z.literal('group'), agents: z.array(uuid).min(1).max(512)
            .refine(ids => new Set(ids).size === ids.length) }),
    z.strictObject({ kind: z.literal('role'), id: taskKey }),
    z.strictObject({ kind: z.literal('task'), id: taskKey }),
    z.strictObject({ kind: z.literal('resource'), id: taskKey }),
]);
const positive = z.number().int().positive();
const stamp = z.iso.datetime({ precision: 3 }).refine(x => Number.isFinite(Date.parse(x)));
const message = z.string().trim().min(1).max(2000).refine(s => !/[\uD800-\uDFFF]/u.test(s));
const base = { request: id, id };
const instruction = { text: message, effect: z.enum(['stop', 'notice']), expiresAt: stamp.optional() };
const command = z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('publish'), ...base, ...instruction, scope }),
    z.strictObject({ action: z.literal('replace'), ...base, ...instruction, previous: positive }),
    z.strictObject({ action: z.literal('revoke'), ...base, previous: positive, reason: message }),
]);
const record = z.strictObject({
    ...base, ...instruction, scope, seq: positive, version: positive, actor: uuid, at: stamp,
    action: z.enum(['publish', 'replace', 'revoke']), reason: message.optional(), previous: positive.optional(),
});
function transition(prior, input, actor, at, seq) {
    const identity = { seq, actor, at, version: (prior?.version ?? 0) + 1 };
    if (input.action === 'publish') {
        check(!prior, 'DIRECTIVE_EXISTS');
        return { ...input, ...identity };
    }
    check(prior && prior.version === input.previous, 'DIRECTIVE_CONFLICT');
    check(prior.action !== 'revoke', 'DIRECTIVE_REVOKED');
    if (input.action === 'revoke')
        return { ...prior, ...input, ...identity };
    return { ...input, scope: prior.scope, ...identity };
}
export function prepareDirective(events, value, actorId, now) {
    const input = command.parse(value);
    const actor = uuid.parse(actorId);
    guard(input);
    const replay = events.find(e => e.request === input.request);
    const end = replay ? replay.seq - 1 : events.length;
    const prior = events.slice(0, end).findLast(e => e.id === input.id);
    if (replay) {
        check(replay.actor === actor && replay.action === input.action && replay.id === input.id &&
            replay.previous === ('previous' in input ? input.previous : undefined), 'REQUEST_ID_CONFLICT');
        check(isDeepStrictEqual(replay, transition(prior, input, actor, replay.at, replay.seq)), 'REQUEST_ID_CONFLICT');
        return { item: replay, replayed: true };
    }
    if (input.action !== 'revoke' && input.expiresAt)
        check(Date.parse(input.expiresAt) > now, 'DIRECTIVE_EXPIRED');
    const item = transition(prior, input, actor, new Date(now).toISOString(), end + 1);
    return { item, replayed: false };
}
// Validate every link before opening an import target, including restrictions
// that have since expired. Never import an isolated snapshot as a valid chain.
export function validatedJournal(data, tick) {
    check(Array.isArray(data), 'INVALID_DIRECTIVE_HISTORY');
    const seen = new Set();
    const latest = new Map();
    return data.map((value, i) => {
        tick();
        const e = record.parse(value);
        const { request, id, action, actor, at, previous, scope, expiresAt, text, effect, reason } = e;
        const common = { request, id, text, effect, ...(expiresAt && { expiresAt }) };
        const input = command.parse(action === 'revoke' ? { action, request, id, previous, reason }
            : action === 'publish' ? { ...common, action, scope } : { ...common, action, previous });
        check(!seen.has(request) && (action === 'revoke' || !expiresAt || Date.parse(expiresAt) > Date.parse(at)) &&
            isDeepStrictEqual(e, transition(latest.get(id), input, actor, at, i + 1)), 'INVALID_DIRECTIVE_HISTORY');
        seen.add(request);
        latest.set(id, e);
        return e;
    });
}
const filter = z.strictObject({
    id: id.optional(), task: taskKey.optional(), role: taskKey.optional(), resource: taskKey.optional(),
    me: z.boolean().optional(), after: z.number().int().nonnegative().default(0),
    limit: positive.max(64).default(16),
});
export function directive(p, actor, action, value) {
    if (action === 'list' || action === 'history' || action === 'show') {
        const q = filter.parse(value);
        check(action !== 'show' || q.id, 'DIRECTIVE_ID_REQUIRED');
        check([q.task, q.role, q.resource, q.me].filter(Boolean).length <= 1, 'INVALID_INPUT');
        return native(p, store => {
            const current = store.directives(action === 'history');
            let rows = q.id ? current.filter(e => e.id === q.id) : current;
            const filtered = q.me || q.task || q.role || q.resource;
            const tasks = q.task ? [store.getTask(q.task)] :
                filtered || (action === 'list' && rows.length) ? store.getRoleContext([]).tasks.filter(t => (!q.me || t.assignment?.holder.sessionUuid === actor.sessionUuid) &&
                    (!q.role || q.role === t.role) && (!q.resource || q.resource === t.resource)) : [];
            if (filtered)
                rows = applicable(rows, actor, tasks, q);
            if (action === 'show') {
                check(rows[0], 'DIRECTIVE_NOT_FOUND');
                return { item: rows[0] };
            }
            const rest = rows.filter(e => e.seq > q.after);
            const items = rest.slice(0, q.limit);
            return { total: rows.length, items, nextAfter: items.length < rest.length ? items.at(-1).seq : null,
                ...(action === 'list' && { directives: selectionSummary(rows, actor, tasks, q) }) };
        });
    }
    const data = z.record(z.string(), z.unknown()).parse(value);
    check(!Object.hasOwn(data, 'action'), 'INVALID_INPUT');
    const input = command.parse({ ...data, action });
    check(!input.id.startsWith(rulePrefix), 'PERSON_ONLY');
    return native(p, store => store.recordDirective(input, actor), true, true);
}
