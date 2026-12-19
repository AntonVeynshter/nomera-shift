import { z } from 'zod';
import { admin, bytes, check, digest, guard, integer, reason } from './core.mjs';
import { knowledge } from './knowledge.mjs';
import { index, watch, stop } from './indexer.mjs';
const actions = {
    knowledge: ['init', 'index', 'watch', 'stop', 'put', 'show', 'history', 'sources', 'search', 'withdraw'],
    ai: [
        'configure',
        'provider',
        'bind',
        'budget',
        'enable',
        'disable',
        'probe',
        'preview',
        'run',
        'status',
        'cancel',
        'results',
        'expenses',
        'diagnose',
        'tick',
        'serve',
        'stop',
        'resolve',
    ],
};
const group = z.enum(['knowledge', 'ai']);
const input = z.strictObject({
    action: z.string().min(1).max(32),
    input: z.string().max(60000).optional(),
    offset: integer(1e8).optional(),
    snapshot: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
});
const readable = new Set([
    'show',
    'history',
    'sources',
    'search',
    'preview',
    'status',
    'results',
    'expenses',
    'diagnose',
]);
function bounded(result, fits, offset, snapshot) {
    guard(result);
    if (!offset && fits(result))
        return result;
    const hash = digest(result);
    check(!offset || snapshot === hash, 'STALE_PAGE');
    const chars = Array.from(JSON.stringify(result));
    check(offset < chars.length, 'OFFSET_OUTSIDE_RESULT');
    for (let size = 1450; size > 0; size = Math.floor(size * 0.75)) {
        const end = Math.min(offset + size, chars.length);
        const page = {
            ok: true,
            encoding: 'json-fragment',
            offset,
            snapshot: hash,
            nextOffset: end < chars.length ? end : null,
            text: chars.slice(offset, end).join(''),
        };
        if (fits(page))
            return page;
    }
    throw new Error();
}
export async function invoke(p, actor, scope, args, fits, mcp = false) {
    try {
        check(bytes(args) <= 65536, 'INPUT_TOO_LARGE');
        const { action, input: encoded, offset = 0, snapshot } = input.parse(args);
        const key = group.parse(scope);
        check(actions[key].includes(action) && !(mcp && ['serve', 'watch'].includes(action)), 'UNKNOWN_ACTION');
        check(readable.has(action) || (!offset && !snapshot), 'MUTATION_PAGE_REFUSED');
        const data = encoded ? JSON.parse(encoded) : {};
        guard({ actor, data });
        let result;
        if (key === 'knowledge') {
            if (action === 'index') {
                admin(actor);
                result = index(p);
            }
            else if (action === 'watch') {
                admin(actor);
                result = await watch(p, data);
            }
            else if (action === 'stop') {
                admin(actor);
                result = stop(p);
            }
            else
                result = knowledge(p, actor, action, data);
        }
        else {
            result = await (await import('./api.mjs')).ai(p, actor, action, data);
        }
        if (key === 'ai' && action === 'tick' && !fits({ ok: true, ...result })) {
            const batch = result;
            const states = {};
            for (const run of batch.results)
                states[run.state] = (states[run.state] ?? 0) + 1;
            const compact = {
                ok: true,
                queued: batch.queued,
                recovered: batch.recovered,
                states,
                ids: batch.results.map((x) => x.id),
                detail: 'Use ai results with each id.',
            };
            check(fits(compact), 'RESULT_LIMIT');
            return compact;
        }
        return bounded({ ok: true, ...result }, fits, offset, snapshot);
    }
    catch (e) {
        return { ok: false, error: { code: e instanceof SyntaxError ? 'INVALID_JSON' : reason(e) } };
    }
}
export const toolsForCaller = () => Object.entries(actions).map(([name, ops]) => ({
    name: 'shift_' + name,
    description: 'Optional ' +
        name +
        ' actions. Supply input as JSON text. No secrets. ' +
        ops.filter((x) => x !== 'serve' && x !== 'watch').join(', ') +
        '. Continue JSON fragments with offset and snapshot.',
    annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: name === 'ai',
    },
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
            action: { enum: ops.filter((x) => x !== 'serve' && x !== 'watch') },
            input: { type: 'string', maxLength: 60000 },
            offset: { type: 'integer', minimum: 0 },
            snapshot: { type: 'string' },
        },
    },
}));
export const help = (scope) => ({
    ok: true,
    actions: actions[group.parse(scope)],
    input: '--input JSON --agent-id UUID --project PATH. Follow nextOffset using --offset N --snapshot HASH.',
});
