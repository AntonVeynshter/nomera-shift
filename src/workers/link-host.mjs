import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { z } from 'zod';
import { createExecutionContext } from '../execution-context.mjs';
import { loadProject, taskStoreOptions } from '../profile-composition.mjs';
import { openStore } from '../store.mjs';
import { authorizeTaskOperation } from '../task-operations.mjs';
import { check, guard, id, integer, label, reason, taskKey } from './core.mjs';
import { taskNotice, compact } from './directive-view.mjs';
import { invoke } from './gateway.mjs';
import { ordinary } from './directive-receipts.mjs';
import { readBrief } from './memory-view.mjs';
import { command, decode, fail, fits, isLook, line, maxPiece, packet, project, uncertain } from './link-protocol.mjs';
const grant = z.strictObject({
    enabled: z.literal(true), project, root: z.string().refine(isAbsolute),
    sessionUuid: z.uuid().toLowerCase(), name: label, access: z.enum(['read', 'work']), notes: z.boolean().optional(),
    look: z.boolean().optional(),
});
function permission(path) {
    check(isAbsolute(path), 'LINK_DISABLED');
    const file = lstatSync(path);
    check(file.isFile() && file.size <= 8192, 'LINK_DISABLED');
    const p = grant.parse(JSON.parse(readFileSync(path, 'utf8')));
    const rel = relative(p.root, realpathSync.native(path));
    check((isAbsolute(rel) || rel.startsWith('..' + sep)) && realpathSync.native(p.root) === p.root, 'LINK_DISABLED');
    check(p.sessionUuid !== process.env.SHIFT_WORKER_ADMIN?.toLowerCase(), 'LINK_DISABLED');
    return p;
}
const n = integer(Number.MAX_SAFE_INTEGER);
const brief = z.strictObject({
    task: taskKey.optional(), me: z.literal(true).optional(), offset: n.optional(), snapshot: z.string().optional(),
});
const claim = z.strictObject({ task: taskKey, revision: n.positive(), generation: n, request: id });
const receipt = z.object({
    replayed: z.boolean(),
    result: z.object({ operation: z.literal('claim'), revision: n, result: z.object({
            assignmentId: z.string(), assignmentGeneration: n, renewalNumber: n.optional(), expiresAt: z.string().optional(),
        }) }),
});
function take(p, actor, input, context) {
    const c = claim.parse(input);
    const store = openStore({
        ...taskStoreOptions(p), initialize: false, operationContext: context,
        rolePolicies: Object.fromEntries((p.roles ?? []).map(r => [r.id, r])),
        authorize: (arg) => arg.action === 'claim' && authorizeTaskOperation(p, arg, { directTaskClaim: true }),
    });
    try {
        const { result, replayed } = receipt.parse(store.claimTask(c.task, {}, {
            actor, requestId: c.request, expectedRevision: c.revision,
            assignmentId: null, assignmentGeneration: c.generation,
        }, { includeOutcome: true }));
        const a = result.result;
        const base = { ok: true, replayed, state: 'claimed', expiresAt: a.expiresAt,
            fence: { revision: result.revision, generation: a.assignmentGeneration, assignment: a.assignmentId,
                renewal: a.renewalNumber ?? 0 } };
        // A replay describes the original write. Do not mix it with a newer lease.
        if (replayed)
            return { ...base, next: 'Historical claim. Check the current task brief.' };
        try {
            return store.readSnapshot(() => {
                const t = store.getTask(c.task);
                check(t.assignment?.id === a.assignmentId && t.revision === result.revision, 'STALE_ASSIGNMENT');
                const notice = taskNotice(store.directives(), actor, t);
                const state = { ...base, blocked: !!t.blocker, directives: notice };
                const out = { ...state, next: notice?.stopped ? notice.action : t.nextAction || 'Check the task brief.' };
                return fits(out) ? out : { ...state, directives: compact(notice), next: 'Read the full task brief before work.' };
            });
        }
        catch {
            return { ...base, next: 'Stop. Refresh the task brief before acting.' };
        }
    }
    finally {
        store.close();
    }
}
const directives = z.strictObject({
    id: id.optional(), task: taskKey.optional(), after: n.optional(),
    offset: n.optional(), snapshot: z.string().optional(),
});
async function run(p, actor, work, { action, input }) {
    const context = createExecutionContext();
    guard(input);
    if (action === 'brief') {
        const q = brief.parse(input);
        const value = readBrief(p, q, actor, context, fits);
        guard(value);
        try {
            return ordinary(p, actor, value, fits);
        }
        catch {
            return value;
        }
    }
    if (action === 'directives') {
        const { offset, snapshot, id, task, after } = directives.parse(input);
        const query = id ? { id } : { ...(task ? { task } : { me: true }), after, limit: 3 };
        return invoke(p, actor, 'directive', { action: id ? 'show' : 'list', input: JSON.stringify(query), offset, snapshot }, fits, true, context);
    }
    check(work || action === 'inbox', 'LINK_READ_ONLY');
    if (action === 'note') {
        const { line } = z.strictObject({ line: z.string().min(1).max(8192) }).parse(input);
        return invoke(p, actor, 'session', { action, input: line }, fits, true, context, 'link');
    }
    if (action === 'inbox' || action === 'relay' || action === 'respond') {
        const { offset, snapshot, ...body } = input;
        return invoke(p, actor, 'directive', { action, input: JSON.stringify(body), offset, snapshot }, fits, true, context);
    }
    if (action === 'claim') {
        const value = take(p, actor, input, context);
        if (!value.replayed && 'directives' in value) {
            guard(value);
            try {
                return ordinary(p, actor, value, fits);
            }
            catch { /* Preserve the native receipt. */ }
        }
        return value;
    }
    // A remote caller cannot select a host checkout.
    check(!Object.hasOwn(input, 'worktree'), 'LINK_INVALID_REQUEST');
    return invoke(p, actor, 'session', { action: action === 'report' ? 'leave' : 'arrive',
        input: JSON.stringify(input) }, fits, true, context);
}
// The file argument comes only from the owner's forced command. There is no
// request field for identity, path, environment, program or command arguments.
export async function answer(path, frame) {
    let binding;
    try {
        binding = permission(path);
    }
    catch {
        return fail('LINK_DISABLED');
    }
    let request;
    try {
        request = packet.parse(decode(frame, maxPiece));
        if (request.action !== 'picture')
            decode(frame);
    }
    catch {
        return fail('LINK_INVALID_REQUEST');
    }
    const { root, project, name, sessionUuid, access } = binding;
    const look = isLook(request);
    if (look && !binding.look)
        return fail('LINK_LOOKS_DISABLED', 'The owner of the project has to allow it on the host with "look": true.');
    if (!look && request.client)
        return fail('LINK_INVALID_REQUEST');
    if (!look && request.action === 'note' && !(binding.notes && access === 'work'))
        return fail('LINK_NOTES_DISABLED');
    if (request.project !== project)
        return fail('LINK_PROJECT_CHANGED');
    let p;
    try {
        p = loadProject(root, { purpose: 'task', capability: 'task',
            resolveArtifactRoots: request.action !== 'brief' });
        if (p.projectId !== project || p.root !== root)
            return fail('LINK_PROJECT_CHANGED');
        if (!statSync(p.dbPath).isFile())
            return fail('LINK_PROJECT_UNAVAILABLE');
    }
    catch {
        return fail('LINK_PROJECT_UNAVAILABLE');
    }
    if (look) {
        const { lookCall } = await import('./link-look.mjs');
        const result = await lookCall(p, { name, sessionUuid }, access === 'work', request, createExecutionContext());
        return request.action === 'picture' || fits(result) ? result : uncertain();
    }
    try {
        const result = await run(p, { name, sessionUuid }, access === 'work', request);
        guard(result);
        return fits(result) ? result : uncertain();
    }
    catch (e) {
        const code = reason(e);
        return code === 'OPERATION_FAILED' ? uncertain() :
            fail(code, 'Stop. Check the task brief and directives before continuing. Retry writes only with the same request.');
    }
}
async function serve(path) {
    if (!path || process.env.SSH_ORIGINAL_COMMAND !== command)
        return fail('LINK_DISABLED');
    const timer = setTimeout(() => process.stdin.destroy(new Error('Timeout')), 10000);
    try {
        const parts = [];
        let size = 0;
        for await (const part of process.stdin) {
            size += part.length;
            if (size > maxPiece)
                return fail('LINK_INVALID_REQUEST');
            parts.push(part);
        }
        const frame = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts));
        return await answer(path, frame);
    }
    finally {
        clearTimeout(timer);
    }
}
// The same entry for `link host GRANT`, so that a key line can name a launcher that stays the same after an update.
export async function host(args) {
    process.stdout.write(line(await serve(args.length === 1 ? args[0] : undefined).catch(uncertain)));
}
if (import.meta.main)
    await host(process.argv.slice(2));
