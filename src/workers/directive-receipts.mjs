import { z } from 'zod';
import { authorizeTaskOperation } from '../task-operations.mjs';
import { createExecutionContext } from '../execution-context.mjs';
import { check, guard, id, label, sha } from './core.mjs';
import { coordinate, once } from './coordination.mjs';
import { visibility } from './evidence-path.mjs';
import { scope } from './directives.mjs';
import { editions, heads, journal } from './directive-view.mjs';
import { addresses, capture, holders } from './audience.mjs';
const uuid = z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i).toLowerCase();
const directory = z.array(z.strictObject({ sessionUuid: uuid, name: label, closed: z.boolean().optional() }))
    .max(2048).refine(rows => rows.length === new Set(rows.map(row => row.sessionUuid)).size);
const exact = z.string().min(1).max(4000).refine(s => !!s.trim() && !/[\ud800-\udfff]/u.test(s) && !s.includes('\0'));
const forward = z.strictObject({
    request: id, id, scope: scope.default({ kind: 'project' }), form: z.enum(['quote', 'paraphrase']), text: exact,
});
const selector = z.strictObject({ id: id.optional(), relay: z.boolean().optional() });
const version = z.number().int().positive();
const report = z.strictObject({
    request: id, id, version, relay: z.literal(true).optional(),
    done: z.literal(true).optional(), blocked: exact.max(500).optional(),
}).refine(data => Boolean(data.done) !== Boolean(data.blocked));
const iso = (at) => new Date(at).toISOString();
const source = (v) => v.relay ? 'relay' : 'directive';
const key = (v) => source(v) + '.' + v.version + '.' + v.id;
const mark = (v, session) => 'shift.seen.' + session + '.' + key(v);
const ref = (v) => ({ id: v.id, version: v.version, ...(v.relay && { relay: true }) });
function people(p) {
    return directory.parse(p.directiveSessions ?? []);
}
function live(p, actor) {
    const sessionUuid = uuid.parse(actor.sessionUuid);
    check(!people(p).some(x => x.sessionUuid === sessionUuid && x.closed), 'SESSION_CLOSED');
    return { sessionUuid, name: label.parse(actor.name) };
}
function get(db, k) {
    const row = db.prepare('SELECT value FROM meta WHERE key=?').get(k);
    return row ? JSON.parse(String(row.value)) : undefined;
}
function all(db, prefix, tick) {
    const rows = [];
    const q = db.prepare('SELECT value FROM meta WHERE key>=? AND key<? ORDER BY key');
    for (const row of q.iterate(prefix + '.', prefix + '/')) {
        tick();
        rows.push(JSON.parse(String(row.value)));
    }
    return rows;
}
function messages(db, now, tick, historical = false) {
    return [...editions(historical ? journal(db, tick) : heads(db, tick), now, historical),
        ...all(db, 'shift.relay', tick)];
}
function previous(known, item, session) {
    return known.some(s => s.sessionUuid === session && s.id === item.id && source(s) === source(item)
        && s.version < item.version);
}
function relevant(db, items, session, tick) {
    const known = all(db, 'shift.seen.' + session, tick);
    const work = items.some(m => ['role', 'task', 'resource'].includes(m.scope.kind)) ? holders(db, tick) : [];
    return items.filter(m => addresses(m.scope, session, work) || previous(known, m, session) ||
        get(db, 'shift.audience.' + key(m))?.some(a => a.sessionUuid === session));
}
function selected(item, q) {
    return (!q.id || q.id === item.id) && (q.relay === undefined || q.relay === ('relay' in item));
}
function status(p, actor, input, ctx) {
    check(process.env.SHIFT_WORKER_ADMIN === actor.sessionUuid ||
        authorizeTaskOperation(p, { action: 'reassign', actor }), 'NOT_AUTHORIZED');
    const q = selector.extend({ version: version.optional() }).parse(input);
    check(!q.version || q.id, 'DIRECTIVE_ID_REQUIRED');
    const roster = people(p);
    return coordinate(p, false, ctx, (db, now, tick) => {
        const items = messages(db, now, tick, !!q.version)
            .filter(m => selected(m, q) && (!q.version || m.version === q.version));
        check(!q.id || items.length, 'DIRECTIVE_NOT_FOUND');
        const work = holders(db, tick);
        const seen = all(db, 'shift.seen', tick);
        const rows = new Map();
        for (const item of items) {
            tick();
            const audience = new Map();
            const add = (a) => audience.set(a.sessionUuid, { sessionUuid: a.sessionUuid, name: a.name });
            if (item.scope.kind === 'agent')
                add({ sessionUuid: item.scope.id });
            if (item.scope.kind === 'group')
                for (const sessionUuid of item.scope.agents)
                    add({ sessionUuid });
            for (const p of get(db, 'shift.audience.' + key(item)) ?? [])
                add(p);
            for (const p of work)
                if (addresses(item.scope, p.sessionUuid, [p]))
                    add(p);
            for (const s of seen) {
                tick();
                if (item.scope.kind === 'project' || (s.id === item.id && source(s) === source(item) && s.version <= item.version))
                    add(s);
            }
            for (const p of roster)
                if (audience.has(p.sessionUuid) || addresses(item.scope, p.sessionUuid, work))
                    audience.set(p.sessionUuid, p);
            for (const person of audience.values()) {
                tick();
                const session = person.sessionUuid;
                const s = get(db, mark(item, session));
                const row = rows.get(session) ?? { ...person, reports: [] };
                row.reports.push({ ...ref(item), state: s?.result ?? (s ? 'seen' : person.closed ? 'closed' : 'silent'),
                    seenAt: s?.seenAt, at: s?.at, reason: s?.reason });
                rows.set(session, row);
            }
        }
        return { instructions: items.map(m => ({ ...ref(m), status: 'relay' in m ? m.form : m.status })),
            sessions: Array.from(rows.values()), coverage: 'Known targets and readers. Silent or closed means unseen.' };
    });
}
export function delivery(p, caller, action, input, context) {
    const ctx = context ?? createExecutionContext();
    if (action === 'status')
        return status(p, caller, input, ctx);
    const actor = live(p, caller);
    if (action === 'inbox') {
        const q = selector.parse(input);
        return coordinate(p, false, ctx, (db, now, tick) => ({
            items: relevant(db, messages(db, now, tick).filter(m => selected(m, q)), actor.sessionUuid, tick),
        }));
    }
    if (action === 'relay') {
        const data = forward.parse(input);
        guard({ data, actor });
        return coordinate(p, true, ctx, (db, now, tick) => once(db, now, actor, 'directive.relay', data, () => {
            const k = 'shift.relay.' + data.id;
            check(!get(db, k), 'RELAY_EXISTS');
            const row = { ...data, relay: true, version: 1, sender: actor, at: iso(now), authority: 'none' };
            db.prepare('INSERT INTO meta(key,value) VALUES (?,?)').run(k, JSON.stringify(row));
            capture(db, key(row), data.scope, tick);
            return { ...ref(row), at: row.at, form: data.form, authority: row.authority };
        }));
    }
    check(action === 'respond', 'UNKNOWN_ACTION');
    const data = report.parse(input);
    guard(data);
    return coordinate(p, true, ctx, (db, now, tick) => once(db, now, actor, 'directive.respond', data, () => {
        const current = data.relay ? get(db, 'shift.relay.' + data.id)
            : editions(heads(db, tick), now).find(row => row.id === data.id);
        check(current && current.version === data.version && (!('status' in current) || current.status === 'active'), 'DIRECTIVE_NOT_CURRENT');
        const k = mark(data, actor.sessionUuid);
        const prior = get(db, k);
        check(prior, 'DELIVERY_REQUIRED');
        const result = data.done ? 'done' : 'blocked';
        const at = iso(now);
        const item = { ...prior, result, at, reason: data.blocked };
        db.prepare('UPDATE meta SET value=? WHERE key=?').run(JSON.stringify(item), k);
        return { ...ref(data), result, at };
    }));
}
function complete(m, s) {
    return s && !('relay' in m) && m.id === s.id && m.version === s.version && m.seq === s.seq &&
        m.status === s.status && s.text === (m.action === 'revoke' ? m.reason : m.text);
}
export const delivered = (db, actor, item) => !!get(db, mark(item, actor.sessionUuid.toLowerCase()));
export function remember(db, now, caller, items) {
    const actor = { sessionUuid: caller.sessionUuid.toLowerCase(), name: caller.name };
    const put = db.prepare('INSERT OR IGNORE INTO meta(key,value) VALUES (?,?)');
    for (const item of items)
        put.run(mark(item, actor.sessionUuid), JSON.stringify({ ...ref(item), ...actor, seenAt: iso(now) }));
}
// Called once on the final presentation. Never sign for an abbreviation, a
// generic stop flag, a task's holder, a preflight or an anonymous observer.
export function ordinary(p, caller, body, fits) {
    if (!p || !caller?.sessionUuid || body.ok === false)
        return body;
    const actor = live(p, caller);
    const session = actor.sessionUuid;
    const ctx = createExecutionContext();
    const taskView = body;
    const task = taskView.scope === 'task' ? taskView : taskView.task;
    let recheck;
    const plan = coordinate(p, false, ctx, (db, now, tick) => {
        if (task?.id)
            recheck = get(db, 'shift.recheck.' + sha(task.id));
        const current = messages(db, now, tick);
        if (!current.length)
            return { body, delivered: [] };
        const delivered = [];
        const other = [];
        const changes = [];
        const read = all(db, 'shift.seen.' + session, tick);
        const keys = new Set(read.map(key));
        for (const item of current) {
            tick();
            if (keys.has(key(item)))
                continue;
            if (complete(item, body.directives) || complete(item, body.task?.directives))
                delivered.push(item);
            else if (previous(read, item, session))
                changes.push(item);
            else if ('relay' in item || (item.status === 'active' && item.seq !== body.directives?.seq &&
                item.seq !== body.task?.directives?.seq))
                other.push(item);
        }
        // Never let a secondary message replace or demote the native task guard.
        const pending = relevant(db, [...changes.reverse(), ...other], session, tick);
        const m = pending[0];
        if (!m)
            return { body, delivered };
        const item = 'relay' in m ? m : { ...ref(m), status: m.status, scope: m.scope, action: m.action,
            ...(m.status === 'active' && { effect: m.effect }),
            text: m.action === 'revoke' ? m.reason : m.text, at: m.at, actor: m.actor };
        const full = { ...body, inbox: { pending: pending.length, item } };
        if (fits(full)) {
            guard(item);
            delivered.push(m);
            return { body: full, delivered };
        }
        const pointer = { ...body, inbox: { pending: pending.length, see: 'directive inbox' } };
        return { body: fits(pointer) ? pointer : body, delivered };
    });
    if (plan.delivered.length) {
        try {
            coordinate(p, true, ctx, (db, now) => remember(db, now, actor, plan.delivered));
        }
        catch { /* Optional receipt contention must not hide a presented warning. */ }
    }
    if (recheck && recheck.revision === task?.revision) {
        const full = { ...plan.body, needsRecheck: recheck };
        if (recheck.path && visibility(p, ctx, false)(recheck.path) && fits(full))
            return full;
        const short = { ...plan.body, needsRecheck: { scan: recheck.scan } };
        if (fits(short))
            return short;
    }
    return plan.body;
}
// The gateway has already selected, validated and bounded this exact document.
// A final fragment on its own is insufficient, including on an offset retry.
export function received(p, caller, document, presented, ctx) {
    const actor = live(p, caller);
    const { item, items = [] } = document;
    const visible = item ? [item] : items;
    if (!visible.length)
        return;
    const page = presented;
    coordinate(p, true, ctx ?? createExecutionContext(), (db, now) => {
        if (page.encoding === 'json-fragment' && page.snapshot) {
            const k = 'shift.fragment.' + actor.sessionUuid + '.' + page.snapshot;
            const prior = get(db, k) ?? 0;
            if (page.offset === undefined || page.offset > prior)
                return;
            if (page.nextOffset != null) {
                if (page.nextOffset > prior)
                    db.prepare('INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(page.nextOffset));
                return;
            }
            db.prepare('DELETE FROM meta WHERE key=?').run(k);
        }
        remember(db, now, actor, visible);
    });
}
