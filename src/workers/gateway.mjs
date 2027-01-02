import { z } from 'zod';
import { admin, bytes, check, digest, guard, integer, reason, SemanticFailure, Told } from './core.mjs';
import { knowledge } from './knowledge.mjs';
import { index, watch, stop, diagnose, coverage, retry } from './indexer.mjs';
const actions = {
    look: ['next', 'submit', 'list', 'show', 'note', 'turn', 'rules', 'send', 'answers', 'doing', 'suggest'],
    cleanup: ['scan', 'list', 'close', 'undo'],
    session: ['arrive', 'leave', 'note', 'recover'],
    files: ['claim', 'check', 'list', 'release', 'allow', 'submit', 'compare', 'impact', 'rechecks', 'sources', 'findings', 'credits'],
    resource: ['take', 'renew', 'release', 'list', 'wait'],
    directive: ['publish', 'replace', 'revoke', 'list', 'history', 'show', 'relay', 'inbox', 'respond', 'status'],
    handoff: ['publish', 'replace', 'withdraw', 'read', 'link', 'inbox', 'outbox', 'show'],
    knowledge: [
        'init',
        'index',
        'hints',
        'feedback',
        'diagnose',
        'coverage',
        'retry',
        'build',
        'hybrid',
        'graph',
        'estimate',
        'embed',
        'encode',
        'extract',
        'recall',
        'watch',
        'stop',
        'put',
        'show',
        'history',
        'sources',
        'search',
        'withdraw',
    ],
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
const group = z.enum(['look', 'knowledge', 'ai', 'handoff', 'directive', 'resource', 'files', 'session', 'cleanup']);
const input = z.strictObject({
    action: z.string().min(1).max(32),
    input: z.string().max(60000).optional(),
    offset: integer(1e8).optional(),
    snapshot: z
        .string()
        .regex(/^[a-f0-9]{64}(?:\.[A-Z0-9_]{2,64})?$/)
        .optional(),
});
const readable = new Set([
    'recover',
    'answers',
    'findings',
    'credits',
    'rechecks',
    'compare',
    'check',
    'list',
    'show',
    'rules',
    'hints',
    'inbox',
    'outbox',
    'history',
    'sources',
    'search',
    'coverage',
    'hybrid',
    'graph',
    'estimate',
    'preview',
    'status',
    'results',
    'expenses',
    'diagnose',
]);
// Knowledge reads validate reviewed artifacts on demand in solutionProof.
// Missing unrelated directories must not block reading independent records.
export function requiresArtifactRoots(scope, action) {
    return scope !== 'knowledge' || typeof action !== 'string' || !readable.has(action);
}
function bounded(result, fits, offset, snapshot, recall) {
    guard(result);
    if (!offset && fits(result))
        return result;
    // A continuation can run in a different process. Carry only the original
    // diagnostic and revalidate the entire live result, caller and query.
    const fallback = recall && 'fallback' in result ? String(result.fallback) : '';
    const hash = recall ? digest([recall, result]) + (fallback ? '.' + fallback : '') : digest(result);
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
export async function invoke(p, actor, scope, args, fits, mcp = false, context, origin = 'local') {
    try {
        check(bytes(args) <= 65536, 'INPUT_TOO_LARGE');
        const { action, input: encoded, offset = 0, snapshot } = input.parse(args);
        const key = group.parse(scope);
        // An answer belongs to the person. Agents get no action for it.
        check(!(key === 'look' && ['accept', 'return', 'reopen', 'open', 'key', 'demo', 'save', 'rule', 'unrule', 'close', 'derive', 'restore', 'dismiss', 'batch'].includes(action)), 'PERSON_ONLY');
        check(actions[key].includes(action) && !(mcp && ['serve', 'watch'].includes(action)), 'UNKNOWN_ACTION');
        check((readable.has(action) && !(key === 'files' && action === 'sources')) || (action === 'recall' && offset > 0) || (!offset && !snapshot), 'MUTATION_PAGE_REFUSED');
        if (key === 'session' && action === 'note') {
            const budget = context ?? (await import('../execution-context.mjs')).createExecutionContext();
            guard({ actor, encoded });
            const cmd = (await import('./shortcuts.mjs')).expand(p, actor, encoded ?? '', budget);
            return invoke(p, actor, cmd.scope, { action: cmd.action, input: cmd.input }, fits, mcp, budget, origin);
        }
        const data = encoded ? JSON.parse(encoded) : {};
        guard({ actor, data });
        let result;
        if (key === 'look') {
            const budget = context ?? (await import('../execution-context.mjs')).createExecutionContext();
            result = (await import('./look-agent.mjs')).lookAction(p, actor, action, data, budget, undefined, origin === 'link');
            if (!readable.has(action))
                return { ok: true, ...result };
            return bounded({ ok: true, ...result }, fits, offset, snapshot);
        }
        if (key === 'session') {
            const { sessionAction } = await import('./session.mjs');
            const budget = context ?? (await import('../execution-context.mjs')).createExecutionContext();
            if (action === 'recover') {
                const view = (await import('./recovery.mjs')).recover(p, actor, data, budget, fits);
                return bounded({ ok: true, ...view }, fits, offset, snapshot);
            }
            return sessionAction(p, actor, action, data, budget, fits);
        }
        if (key === 'cleanup') {
            const { cleanup } = await import('./cleanup.mjs');
            const budget = context ?? (await import('../execution-context.mjs')).createExecutionContext();
            result = cleanup(p, actor, action, data, budget, fits);
            if (action !== 'list')
                return result;
        }
        else if (key === 'files') {
            const { filesAction } = await import('./files.mjs');
            const budget = context ?? (await import('../execution-context.mjs')).createExecutionContext();
            if (['sources', 'findings', 'credits'].includes(action)) {
                result = (await import('./assets.mjs')).assets(p, actor, action, data, budget);
                if (action === 'sources')
                    return result;
            }
            else if (action === 'impact' || action === 'rechecks')
                result = (await import('./impact.mjs')).impact(p, actor, action, data, budget, fits);
            else
                result = filesAction(p, actor, action, data, budget, fits, origin);
            if (!readable.has(action))
                return result;
        }
        else if (key === 'resource') {
            const { resourceAction, shortResource } = await import('./resource.mjs');
            const budget = context ?? (await import('../execution-context.mjs')).createExecutionContext();
            result = await resourceAction(p, actor, action, data, budget, fits);
            if (action !== 'list' && action !== 'wait')
                return shortResource({ ok: true, ...result }, fits);
        }
        else if (key === 'directive' && ['relay', 'inbox', 'respond', 'status'].includes(action)) {
            result = (await import('./directive-receipts.mjs')).delivery(p, actor, action, data, context);
        }
        else if (key === 'directive')
            result = (await import('./directives.mjs')).directive(p, actor, action, data);
        else if (key === 'handoff')
            result = (await import('./handoff.mjs')).handoff(p, actor, action, data);
        else if (key === 'knowledge') {
            if (action === 'feedback')
                result = (await import('./hint-delivery.mjs')).feedback(p, actor, data);
            else if (action === 'hints')
                result = (await import('./hint-delivery.mjs')).requestedHints(p, data);
            else if (action === 'recall' && offset > 0) {
                admin(actor);
                const fallback = snapshot?.split('.')[1];
                const current = await (await import('./hybrid.mjs')).memory(p, actor, 'hybrid', data);
                result = fallback ? { ...current, fallback } : current;
            }
            else if (action === 'coverage')
                result = coverage(p, actor, data);
            else if (action === 'retry')
                result = retry(p, actor, data);
            else if (['build', 'hybrid', 'graph', 'estimate', 'embed', 'encode', 'extract', 'recall'].includes(action))
                result = await (await import('./hybrid.mjs')).memory(p, actor, action, data);
            else if (action === 'diagnose') {
                admin(actor);
                result = diagnose(p, data);
            }
            else if (action === 'index') {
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
        const recall = action === 'recall' ? { project: p.projectId, caller: actor.sessionUuid, data } : undefined;
        const presented = bounded({ ok: true, ...result }, fits, offset, snapshot, recall);
        if (key === 'directive' && ['list', 'history', 'show', 'inbox'].includes(action)) {
            try {
                (await import('./directive-receipts.mjs')).received(p, actor, result, presented, context);
            }
            catch { /* Keep the native read available if an optional receipt cannot be written. */ }
        }
        return presented;
    }
    catch (e) {
        if (e instanceof SemanticFailure)
            return { ok: false, error: e.detail };
        if (scope === 'look')
            return (await import('./look-help.mjs')).refusal(e instanceof SyntaxError ? 'INVALID_JSON' : reason(e), e instanceof Told ? e.say : undefined);
        return { ok: false, error: { code: e instanceof SyntaxError ? 'INVALID_JSON' : reason(e), ...(e instanceof Told && { say: e.say }) } };
    }
}
export const toolsForCaller = () => Object.entries(actions).map(([name, ops]) => ({
    name: ['look', 'resource', 'files', 'session', 'cleanup'].includes(name) ? 'shift_' + name : 'shift_' + name,
    description: 'Optional ' +
        name +
        ' actions. Supply input as JSON text. No secrets. ' +
        (name === 'session' ? 'For note supply plain text as in session help. ' : '') +
        ops.filter((x) => x !== 'serve' && x !== 'watch').join(', ') +
        '. Continue JSON fragments with offset and snapshot.',
    annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: name === 'ai' || name === 'knowledge',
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
    ...(scope === 'look' && {
        next: 'Use {} for your task: yours, sent back by the person, or the next one. It is assigned to you.',
        submit: 'Use {task or title, after}. Optional before, place, build, note, points (1-6 labels). Use project picture or video paths. For an invisible change use unseen with the reason instead.',
        reads: 'Your submissions: list {} or {all:true}. Show {look}.',
        short: 'look send "Title" --after FILE --agent NAME [--point TEXT]. look answers --agent NAME. look doing "Progress" --agent NAME. look suggest TASK "Reason" --agent NAME. Reuse the same name or pass --agent-id UUID. MCP suggest uses {task, reason}. Only the person closes.',
        note: 'Use {task, text} for progress, add ask:true for a question to the person.',
        rules: 'Use {} or {place} for what the person wants every time.',
        turn: 'Use {name} before a shared thing such as editor, {name, done:true} after. Add checked:true if you made sure the earlier user is gone.',
        person: 'The person runs: nomera-shift open. Or in their own terminal: nomera-shift look accept LOOK, nomera-shift look return LOOK "words".',
        guide: 'See docs/looks.md.',
    }),
    ...(scope === 'cleanup' && {
        scan: 'Use {request}. List {scan,group?} or {batch}. Inspect evidence with task show and history.',
        close: 'Owner only. Use {scan,group,yes:true,request} or replace group with tasks (IDs).',
        undo: 'Use {batch,request} with the close request as batch. Retry with the identical input.',
    }),
    ...(scope === 'session' && {
        recover: 'Use {task} for a read-only checkpoint after expiry. Use {task,detail:true} for all files.',
        note: 'Plain input: take ID RESOURCE REASON / stay ID TAKE-ID / free ID / edit ID TASK BRANCH PATH... / give ID PROOF RESULT | NEXT / tell ID TEXT / read ID / done ID / blocked ID REASON.',
        arrive: 'Use {task,request,nextVisit?,worktree?} for your own assignment. Use a project-relative checkout. Keep the fence.',
        leave: 'Use {task,request,fence,result,evidence,next,mode,nextVisit?}. Choose renew or release.',
        timing: 'Use ISO timestamps with a UTC offset. Check the original operation before continuing.',
    }),
    ...(scope === 'files' && {
        claim: 'Use {task,revision,assignment,generation,branch,paths,request}. Check {branch,paths} without writing.',
        release: 'Use the same task fences with claim and a fresh request. Submit also needs version.',
        sources: 'Use {request,root,lists,baseline?}. Read findings {scan,start?,issue?} and credits {scan}.',
        impact: 'Use {request,paths} or {request,commit}, optional task or worktree and map. Read rechecks by scan or task.',
        review: 'List {} or {task}. Compare {left,right} local branches. A coordinator can allow with conflict and reason.',
    }),
    ...(scope === 'resource' && {
        take: 'Use {resource,reason,request}. Confirm an offer with a fresh request. Set checked to the inspected stale ticket.',
        renew: 'Use {resource,ticket,request,reason?} before your time ends. The reply has until and latest, the limit for one turn.',
        release: 'Use {resource,ticket,request}. Save the ticket from take. Reuse an identical request on retry.',
        missed: 'A missed offer keeps your place. Two in a row move you to the end. Take with back (ISO time, within a day) keeps it for your return.',
        read: 'List {} or {resource}. Wait {resource,waitMs} up to 15000 ms. No background wakeup.',
    }),
    ...(scope === 'directive' && {
        delivery: 'Relay {id,request,form,text,scope?} as quote or paraphrase. Inbox reads your instructions. Status is for the owner.',
        respond: 'Use {id,version,request,done:true} or replace done with blocked and a reason. Add relay:true for a relay.',
        publish: 'Use {id, request, scope, effect: stop or notice, text, expiresAt?}. Times use UTC with milliseconds.',
        update: 'Replace with {id, request, previous, effect, text, expiresAt?}. Revoke with {id, request, previous, reason}. Previous is the current version.',
        reads: 'List current heads or history with optional id, task, me, role, resource, after and limit. Show takes id. See docs/directives.md.',
    }),
    ...(scope === 'handoff' && {
        readViews: 'inbox or outbox {task, history?, after?, limit?}, show {seq}.',
        writes: 'Use {task, revision, generation, assignment, request, data}. Copy assignmentId from brief, including null. Reuse an identical request on retry.',
        publish: 'Source task. Use data {to: [taskId], result, next, evidence?, artifacts?, commit?, sha256?, version?, durable?}.',
        update: 'Source task. Replace uses previous plus a new report without to. Withdraw uses previous and reason.',
        receipt: 'Recipient task. Optional read uses previous. Link uses previous and proof, the native event sequence for observed work. See docs/handoffs.md.',
    }),
    ...(scope === 'knowledge' && {
        memory: 'Build a local projection with build. Use hybrid {q,context?}, graph {from,to?} and coverage. See docs/hybrid.md.',
        hints: 'Use {task} for suggestions. Feedback takes {task,id,revision,vote} with helpful or irrelevant. Operator diagnose accepts {task?, after?} and returns safe references and reason codes.',
    }),
    input: '--input JSON --agent-id UUID --project PATH. Follow nextOffset using --offset N --snapshot HASH.',
});
