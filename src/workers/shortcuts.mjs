import { check, digest, id } from './core.mjs';
import { coordinate } from './coordination.mjs';
import { seat } from './file-state.mjs';
// Short names address the caller's original receipt. Never substitute the most recent owner.
export function expand(p, actor, line, context) {
    const match = /^(\w+) (\S+)(?: (.+))?$/u.exec(line);
    check(match, 'INVALID_NOTE');
    const [, verb, key, tail = ''] = match;
    const label = id.parse(key);
    const ref = (op) => 'q.' + digest([actor.sessionUuid.toLowerCase(), op, label]);
    const request = ref(verb);
    const call = (scope, action, data) => ({ scope, action, input: JSON.stringify(data) });
    if (verb === 'read' && !tail)
        return call('directive', 'inbox', { id: label, relay: true });
    if (verb === 'tell')
        return call('directive', 'relay', { request, id: label, form: 'paraphrase', text: tail });
    if (verb === 'done' || verb === 'blocked') {
        check(verb === 'done' ? !tail : !!tail, 'INVALID_NOTE');
        return call('directive', 'respond', { request, id: label, version: 1, relay: true,
            ...(tail ? { blocked: tail } : { done: true }) });
    }
    if (verb === 'take') {
        const [resource, ...reason] = tail.split(' ');
        return call('resource', 'take', { resource, reason: reason.join(' '), request });
    }
    return coordinate(p, false, context, db => {
        const saved = (name, op) => {
            const row = db.prepare('SELECT value FROM meta WHERE key=?').get('shift.intent.' + ref(name));
            if (!row)
                return;
            const old = JSON.parse(String(row.value));
            check(old.actor.toLowerCase() === actor.sessionUuid.toLowerCase() && old.op === op, 'REQUEST_CONFLICT');
            return old;
        };
        if (verb === 'free' && !tail) {
            const old = saved('take', 'resource.take');
            check(old?.result.ticket, 'NO_RESERVATION');
            return call('resource', 'release', { resource: old.input.resource, ticket: old.result.ticket, request });
        }
        // Each stay has its own name, so a repeated line is a retry and never a second extension.
        if (verb === 'stay') {
            const was = db.prepare('SELECT value FROM meta WHERE key=?').get('shift.intent.' + 'q.' +
                digest([actor.sessionUuid.toLowerCase(), 'take', id.parse(tail)]));
            const old = was && JSON.parse(String(was.value));
            check(old?.op === 'resource.take' && old.result.ticket, 'NO_RESERVATION');
            return call('resource', 'renew', { resource: old.input.resource, ticket: old.result.ticket, request });
        }
        const original = saved('edit', 'files.claim');
        if (verb === 'edit') {
            const [task, branch, ...paths] = tail.split(' ');
            check(task && branch && paths.length, 'INVALID_NOTE');
            const current = () => {
                const card = seat(db, task);
                check(card?.assignment, 'CLAIM_TASK_FIRST');
                return { assignment: card.assignment.id, generation: card.assignmentGeneration,
                    revision: card.revision, renewal: card.assignment.renewalNumber };
            };
            const { revision, assignment, generation, renewal } = original?.input ?? current();
            return call('files', 'claim', { task, revision, assignment, generation, renewal, branch, paths, request });
        }
        check(verb === 'give', 'INVALID_NOTE');
        check(original?.result.claim, 'NO_FILE_CLAIM');
        const { task, revision, assignment, generation, renewal } = original.input;
        const parts = /^(\S+) (.+?) \| (.+)$/u.exec(tail);
        check(parts, 'NEED_EVIDENCE_RESULT_AND_NEXT');
        const [, evidence, result, next] = parts;
        return call('session', 'leave', { request, task, fence: { revision, assignment, generation, renewal },
            claim: original.result.claim, mode: 'release', evidence, result, next });
    });
}
