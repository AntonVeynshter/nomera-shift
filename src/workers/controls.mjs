import { z } from 'zod';
import { atomic, check, id, integer, label, row } from './core.mjs';
import { set, setting } from './ledger.mjs';
import { events, fingerprint, lookup, parsePolicy, rule } from './policy.mjs';
// The operator file is the ceiling. RPC parameters may only select or narrow it.
const bind = z.strictObject({
    role: label,
    model: id.optional(),
    tools: z.array(id).max(16).optional(),
    sources: z.array(id).max(16).optional(),
    trigger: z.array(z.enum(events)).max(12).optional(),
    seconds: integer(1800, 1).optional(),
    steps: integer(8, 1).optional(),
    parallel: integer(16, 1).optional(),
    context: integer(1000000, 512).optional(),
    retries: integer(5).optional(),
    maxCost: integer(1e12).optional(),
});
const spend = z.strictObject({
    scope: z.enum(['project', 'role', 'provider']),
    target: label.optional(),
    day: integer(1e12),
    month: integer(1e12),
});
const change = z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('bind'), value: bind }),
    z.strictObject({ action: z.literal('budget'), value: spend }),
    z.strictObject({
        action: z.literal('provider'),
        value: z.strictObject({ model: id, enabled: z.boolean() }),
    }),
]);
function constrained(base, settings) {
    const c = structuredClone(base);
    for (const entry of settings) {
        if (entry.action === 'provider') {
            lookup(c, entry.value.model);
            if (!entry.value.enabled)
                for (const b of c.bindings) {
                    b.models = b.models.filter((id) => id !== entry.value.model);
                    b.fallbacks = b.fallbacks.filter((id) => id !== entry.value.model);
                    if (!b.models.length)
                        b.enabled = false;
                }
        }
        else if (entry.action === 'budget') {
            const { scope, target, day, month } = entry.value;
            const limit = scope === 'project'
                ? c.budget
                : scope === 'provider'
                    ? c.pools.find((x) => x.family === target)?.budget
                    : rule(c, target ?? '').budget;
            check(limit && day <= limit.day && month <= limit.month, 'BUDGET_OUTSIDE_POLICY');
            limit.day = day;
            limit.month = month;
        }
        else {
            const { role, model, ...limits } = entry.value;
            const b = rule(c, role);
            if (model) {
                check(b.models.includes(model), 'MODEL_NOT_APPROVED');
                b.models = [model];
            }
            for (const field of ['tools', 'sources', 'trigger']) {
                const permitted = b[field];
                check(limits[field]?.every((x) => permitted.includes(x)) ?? true, 'PERMISSION_OUTSIDE_POLICY');
            }
            for (const field of ['seconds', 'steps', 'parallel', 'retries', 'context', 'maxCost'])
                check((limits[field] ?? 0) <= b[field], 'LIMIT_OUTSIDE_POLICY');
            Object.assign(b, limits);
            b.files = b.files.filter((f) => b.sources.includes(f.kind));
            if (!b.sources.includes('knowledge'))
                b.tools = b.tools.filter((x) => x !== 'lookup');
        }
    }
    for (const b of c.bindings)
        check(b.models.length, 'PRIMARY_MODEL_REQUIRED');
    return parsePolicy(c);
}
function changes(db) {
    return z
        .array(change)
        .max(256)
        .parse(JSON.parse(setting(db, 'controls') ?? '[]'));
}
export const runtime = (db, c) => constrained(c, changes(db));
function key(entry) {
    if (entry.action === 'bind')
        return 'role:' + entry.value.role;
    if (entry.action === 'provider')
        return 'provider:' + entry.value.model;
    return 'limit:' + entry.value.scope + ':' + (entry.value.scope === 'project' ? '' : entry.value.target);
}
export function control(db, p, c, action, value) {
    const next = change.parse({ action, value });
    return atomic(db, () => {
        check(!row(db, "SELECT 1 FROM worker_runs WHERE state IN ('preparing','sent','applying')"), 'RUN_ACTIVE');
        const edits = changes(db).filter((x) => key(x) !== key(next));
        if (next.action === 'bind') {
            const previous = changes(db).find((v) => key(v) === key(next));
            if (previous?.action === 'bind')
                next.value = { ...previous.value, ...next.value };
        }
        edits.push(next);
        check(edits.length <= 256, 'CONTROL_LIMIT');
        const active = constrained(c, edits);
        set(db, 'controls', JSON.stringify(edits));
        set(db, 'policy', fingerprint(active, p));
        return { action, applied: next.value };
    });
}
