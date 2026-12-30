// Strict source for src/workers. Rebuild with npm run build:workers.
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { sensitiveSourceRule } from '../source-policy.mjs';
import { openStore } from '../store.mjs';
import { taskStoreOptions, loadProject } from '../profile-composition.mjs';
import { authorizeTaskOperation } from '../task-operations.mjs';
import { z } from 'zod';
export class Refusal extends Error {
}
// A refusal that already says in plain words what happened and what to do.
export class Told extends Refusal {
    say;
    constructor(code, say) { super(code); this.say = say; }
}
export function check(value, reason) {
    if (!value)
        throw new Refusal(reason);
}
// Only internal refusals have trusted codes. Provider and parser exceptions can
// contain input text, credentials and arbitrary error.code values.
function semanticCode(stage, e, kind) {
    if (e instanceof Refusal && /^(?:HTTP_[1-5]\d\d|[A-Z][A-Z_]{1,63})$/.test(e.message))
        return e.message;
    if (e instanceof Error && ['TimeoutError', 'AbortError'].includes(e.name))
        return 'PROVIDER_TIMEOUT';
    if (stage === 'transport')
        return 'PROVIDER_UNAVAILABLE';
    if (stage === 'response')
        return 'INVALID_RESPONSE';
    if (stage === 'usage')
        return 'USAGE_UNCERTAIN';
    if (stage === 'decode') {
        if (e instanceof SyntaxError)
            return 'INVALID_JSON';
        if (e instanceof z.ZodError)
            return kind === 'extract' ? 'INVALID_EXTRACTION' : 'INVALID_VECTOR';
    }
    return 'OPERATION_FAILED';
}
export class SemanticFailure extends Refusal {
    detail;
    constructor(run, trace, error, kind) {
        const code = semanticCode(trace.stage, error, kind);
        super(code);
        this.detail = { run, code, ...trace };
    }
}
export function reason(e) {
    if (e instanceof Refusal)
        return e.message;
    if (e instanceof z.ZodError)
        return 'INVALID_INPUT';
    if (e instanceof Error && 'code' in e && typeof e.code === 'string' && /^[A-Z0-9_]{2,64}$/.test(e.code))
        return e.code;
    return 'OPERATION_FAILED';
}
export const sha = (s) => createHash('sha256').update(s).digest('hex');
export const digest = (obj) => sha(JSON.stringify(obj));
export const bytes = (obj) => Buffer.byteLength(JSON.stringify(obj));
export const now = () => new Date().toISOString();
export const label = z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[^\p{Cc}]+$/u);
// Native task identities are exact keys, not display labels. Refuse unsupported
// keys explicitly instead of normalizing a different legitimate recipient.
export const taskKey = z.string().min(1).max(200).regex(/^[^\p{Cc}]+$/u)
    .refine((value) => value.trim().length > 0);
export const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/);
export const text = z.string().trim().min(1).max(4000);
export const integer = (max, min = 0) => z.number().int().min(min).max(max);
export const envKeys = /^(?:SHIFT_AI_KEY_[A-Z0-9_]+|OPENAI_API_KEY|ANTHROPIC_API_KEY)$/;
export function guard(data) {
    const inspected = JSON.stringify(data);
    check(!sensitiveSourceRule(inspected) &&
        !/(?:\b(?:sk|ghp|github_pat|xox[baprs])[-_][a-z0-9_-]{10,}|-----BEGIN [^"]*PRIVATE KEY|\bbearer\s+\S+|(?:api[_ -]?key|password|access[_ -]?token|authorization|client[_ -]?secret)[\\"]*\s*[:=]|https?:\/\/[^/\s"]+@)/i.test(inspected), 'SENSITIVE_CONTENT');
    for (const key of Object.keys(process.env).filter((k) => envKeys.test(k))) {
        const value = process.env[key];
        check(!value || !inspected.includes(JSON.stringify(value).slice(1, -1)), 'SENSITIVE_CONTENT');
    }
}
export function admin(actor) {
    check(process.env.SHIFT_WORKER_ADMIN === actor.sessionUuid, 'OWNER_LAUNCH_REQUIRED');
}
export const reload = (p) => loadProject(p.root, { purpose: 'task', capability: 'task' });
export function native(p, fn, write = false, addressed = false) {
    const store = openStore({
        ...taskStoreOptions(p),
        readOnly: !write,
        initialize: false,
        rolePolicies: Object.fromEntries((p.roles ?? []).map((r) => [r.id, r])),
        authorize: (arg) => arg.action === 'directive' ? addressed && !!arg.actor &&
            (process.env.SHIFT_WORKER_ADMIN === arg.actor.sessionUuid ||
                authorizeTaskOperation(p, { ...arg, action: 'reassign' })) :
            (addressed ? ['handoff', 'comment', 'reassign'] : ['claim', 'release', 'comment', 'create'])
                .includes(arg.action) && authorizeTaskOperation(p, arg),
    });
    try {
        return write ? fn(store) : store.readSnapshot(() => fn(store));
    }
    finally {
        store.close();
    }
}
export function roles(p) {
    const { rolePolicy } = native(p, (s) => s.getRoleContext([]));
    return rolePolicy.header ? rolePolicy.roles : (p.roles ?? []);
}
export function task(p, key) {
    const t = native(p, (s) => s.getTask(key));
    check(t, 'TASK_NOT_FOUND');
    return t;
}
export const row = (db, sql, ...args) => db.prepare(sql).get(...args);
export const rows = (db, sql, ...args) => db.prepare(sql).all(...args);
export const execute = (db, sql, ...args) => db.prepare(sql).run(...args).changes;
export function atomic(db, fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
        const result = fn();
        db.exec('COMMIT');
        return result;
    }
    catch (e) {
        if (db.isTransaction)
            db.exec('ROLLBACK');
        throw e;
    }
}
