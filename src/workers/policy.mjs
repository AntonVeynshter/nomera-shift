import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import { z } from 'zod';
import { check, digest, guard, id, integer, label, roles, taskKey, text } from './core.mjs';
const units = integer(1e12);
export const budget = z.strictObject({
    day: units,
    month: units,
    resetHour: integer(23).default(0),
    resetDay: integer(31, 1).default(1),
});
const key = z.string().regex(/^SHIFT_AI_KEY_[A-Z0-9_]{1,48}$/);
const url = z.url().max(512);
const names = z.array(id).max(16);
const wire = z.enum(['openai', 'anthropic', 'compatible', 'local']);
const provider = z.strictObject({
    id,
    wire,
    family: id,
    model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,180}$/),
    endpoint: url,
    keyEnv: key.optional(),
    priceId: id,
    window: integer(4000000, 256),
    output: integer(128000, 16),
    features: z
        .array(z.enum(['images', 'structured', 'tools', 'cache', 'effort']))
        .max(5)
        .default([]),
    efforts: names.default([]),
    rpm: integer(100000, 1).default(30),
    parallel: integer(32, 1).default(1),
    imageTokens: integer(1000000, 1).optional(),
    imageFee: units.default(0),
    requestFee: units.default(0),
});
export const events = [
    'created',
    'review',
    'blocked',
    'question',
    'answer',
    'released',
    'completed',
    'repeated-error',
    'decision',
    'direct',
    'recheck',
];
const channel = z.enum([
    'task',
    'history',
    'brief',
    'knowledge',
    'evidence',
    'activity',
    'sources',
    'diff',
    'tests',
    'images',
    'web',
]);
const tool = z.enum(['lookup', 'read', 'publish', 'create', 'propose', 'remember']);
const binding = z.strictObject({
    role: label,
    models: names.min(1),
    fallbacks: names.default([]),
    instructions: text,
    enabled: z.boolean().default(false),
    trigger: z.array(z.enum(events)).max(16).default([]),
    taskRoles: z.array(label).max(100).default([]),
    tools: z.array(tool).max(8).default([]),
    sources: z.array(channel).max(12),
    context: integer(1000000, 512),
    files: z
        .array(z.strictObject({
        path: label,
        kind: z.enum(['sources', 'diff', 'tests', 'evidence', 'images']),
        sha256: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
    }))
        .max(16)
        .default([]),
    seconds: integer(1800, 1).default(60),
    steps: integer(8, 1).default(1),
    parallel: integer(16, 1).default(1),
    retries: integer(5).default(0),
    delayMs: integer(300000, 100).default(1000),
    effort: id.optional(),
    artifact: z.enum(['report', 'review', 'solution']).default('report'),
    cross: z.boolean().default(false),
    execution: z.enum(['assist', 'claim']).default('assist'),
    maxCost: units,
    budget,
    external: z.boolean().default(false),
    fixRole: label.optional(),
    anchor: label.optional(),
    query: label.optional(),
    whenMissing: z.boolean().default(false),
    cache: z.boolean().default(false),
});
const policySchema = z.strictObject({
    projectId: label,
    root: z.string().max(2048),
    budget,
    parallel: integer(32, 1).default(2),
    mode: z.enum(['bonus-only', 'approved', 'local-only']).default('bonus-only'),
    memory: z
        .strictObject({
        embed: z
            .strictObject({
            role: label,
            model: id,
            dimensions: integer(4096, 1),
            version: id,
            budget,
            grant: z
                .array(z.string().regex(/^[a-f0-9]{64}$/))
                .max(2048)
                .default([]),
        })
            .optional(),
        extract: z
            .strictObject({
            role: label,
            model: id,
            version: id,
            budget,
            grant: z
                .array(z.string().regex(/^[a-f0-9]{64}$/))
                .max(2048)
                .default([]),
        })
            .optional(),
    })
        .optional(),
    providers: z.array(provider).min(1).max(64),
    bindings: z.array(binding).min(1).max(128),
    pools: z
        .array(z.strictObject({ family: id, budget }))
        .min(1)
        .max(64),
    authors: z
        .array(z.strictObject({ task: taskKey, family: id, revision: integer(1e9, 1) }))
        .max(500)
        .default([]),
    search: z.strictObject({ endpoint: url, keyEnv: key.optional(), fee: units }).optional(),
    redact: z.array(label).max(128).default([]),
});
export const parsePolicy = (data) => policySchema.parse(data);
function endpoint(value, local) {
    const u = new URL(value);
    check(!u.username &&
        !u.password &&
        !u.search &&
        !u.hash &&
        (local
            ? ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) && ['https:', 'http:'].includes(u.protocol)
            : u.protocol === 'https:'), 'ENDPOINT_REFUSED');
}
export function lookup(c, key) {
    const m = c.providers.find((x) => x.id === key);
    check(m, 'PROVIDER_UNKNOWN');
    return m;
}
export function rule(c, key) {
    const b = c.bindings.find((x) => x.role === key);
    check(b, 'ROLE_NOT_BOUND');
    return b;
}
export function policy(p, validate = false) {
    const path = process.env.SHIFT_WORKER_POLICY;
    check(path && isAbsolute(path), 'POLICY_NOT_CONFIGURED');
    const file = realpathSync(path), rel = relative(p.root, file);
    check((rel.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')) || isAbsolute(rel)) &&
        statSync(file).size <= 262144, 'POLICY_PATH_REFUSED');
    const c = policySchema.parse(JSON.parse(readFileSync(file, 'utf8')));
    check(c.projectId === p.projectId && realpathSync(c.root) === p.root, 'PROJECT_MISMATCH');
    guard(c);
    check(new Set(c.bindings.map((b) => b.role)).size === c.bindings.length &&
        new Set(c.providers.map((m) => m.id)).size === c.providers.length &&
        new Set(c.pools.map((x) => x.family)).size === c.pools.length, 'DUPLICATE_CONFIGURATION');
    const registry = validate ? roles(p) : [];
    for (const m of c.providers) {
        endpoint(m.endpoint, m.wire === 'local');
        check((m.wire === 'local' || m.keyEnv) && c.pools.some((x) => x.family === m.family), 'PROVIDER_POLICY_REQUIRED');
        check(!['anthropic', 'openai'].includes(m.wire) || m.family === m.wire, 'INVALID_PROVIDER_FAMILY');
        if (m.wire === 'openai')
            check(m.endpoint === 'https://api.openai.com/v1', 'ENDPOINT_REFUSED');
        if (m.wire === 'anthropic')
            check(m.endpoint === 'https://api.anthropic.com/v1', 'ENDPOINT_REFUSED');
    }
    if (c.search)
        endpoint(c.search.endpoint, false);
    for (const b of c.bindings) {
        if (validate)
            for (const r of [b.role, ...b.taskRoles, ...(b.fixRole ? [b.fixRole] : [])])
                check(registry.some((x) => x.id === r), 'ROLE_NOT_FOUND');
        for (const name of [...b.models, ...b.fallbacks])
            lookup(c, name);
        check(!b.cross || b.artifact === 'review', 'CROSS_REQUIRES_REVIEW');
        check(!b.tools.includes('create') || b.fixRole, 'FIX_ROLE_REQUIRED');
        check(!b.tools.includes('lookup') || b.sources.includes('knowledge'), 'LOOKUP_REFUSED');
        check(b.files.every((f) => b.sources.includes(f.kind)), 'FILE_SCOPE_REFUSED');
    }
    return c;
}
export function publicData(c, data) {
    guard(data);
    const value = JSON.stringify(data).toLowerCase();
    check(!c.redact.some((s) => value.includes(s.toLowerCase())), 'CONFIDENTIAL_CONTENT');
}
export function permission(c, b, m) {
    check(c.mode !== 'bonus-only', 'BONUS_GUARANTEE_UNAVAILABLE');
    check(m.wire === 'local' || (c.mode === 'approved' && b.external), 'EXTERNAL_ACCESS_DENIED');
    check(!b.effort || (m.features.includes('effort') && m.efforts.includes(b.effort)), 'EFFORT_UNAVAILABLE');
    check(!b.cache || m.features.includes('cache'), 'CACHE_UNAVAILABLE');
    check(b.context + m.output <= m.window, 'CONTEXT_TOO_LARGE');
}
export function fingerprint(c, p) {
    return digest([c, p.usage?.prices, p.knowledge, p.sourceRead]);
}
