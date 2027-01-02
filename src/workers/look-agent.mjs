// The actions an agent has. Accepting is not one of them.
import { hostname } from 'node:os';
import { z } from 'zod';
import { check, integer, label } from './core.mjs';
import { list, next, note, show, submit } from './look.mjs';
import { coordinate } from './coordination.mjs';
import { doing } from './look-now.mjs';
import { answers } from './look-answers.mjs';
import { suggest } from './look-suggest.mjs';
import { hand } from './look-rules.mjs';
import { giveBack, use } from './look-turns.mjs';
export const agentActions = ['next', 'submit', 'list', 'show', 'note', 'turn', 'rules', 'send', 'answers', 'doing', 'suggest'];
const turning = z.strictObject({ name: label, reason: label.default('Working with it'), done: z.literal(true).optional(), checked: z.literal(true).optional(),
    back: integer(1440, 1).optional() });
export function turn(p, actor, raw, ctx) {
    const a = turning.parse(raw);
    if (a.done)
        return { name: a.name, state: giveBack(p, actor, ctx, a.name) ? 'given back' : 'was not yours' };
    const t = use(p, actor, a.name, a.reason, ctx, { checked: a.checked, ...(a.back && { back: a.back * 60000 }) });
    const at = (ms) => ms ? new Date(ms).toISOString() : undefined;
    if (t.ok)
        return { name: a.name, state: 'yours', until: at(t.until), latest: at(t.latest), ...(t.waiting && { waiting: t.waiting }),
            next: 'Give it back with done:true when you finish. Call turn again before until if you need longer, up to latest.' };
    if (t.over)
        return { name: a.name, state: 'over', next: 'Your turn has ended and others wait. Close it, call turn with done:true, then turn again for a new place in line.' };
    if (a.back)
        return { name: a.name, state: 'kept', by: t.holder.name, until: at(t.until), next: 'Come back in ' + a.back + ' minutes and call turn again. Others may use it until then.' };
    return { name: a.name, state: t.stopped ? 'paused by the owner' : t.gone ? 'left behind' : 'busy', by: t.holder.name, ahead: t.ahead,
        until: at(t.until), ...(t.renewed && { renewed: t.renewed, latest: at(t.latest) }),
        next: t.gone ? 'Its last user stopped answering. Make sure nothing of theirs is still running, then repeat with checked:true.'
            : 'Do other work and ask again later. Your place in line is kept, also when you miss a turn once. If you leave and return later, pass back with the minutes until then.' };
}
export function reportActivity(p, actor, raw, ctx, far = false) {
    const update = z.strictObject({ text: z.string(), task: z.string().optional(), machine: label.optional() }).parse(raw);
    coordinate(p, true, ctx, (db, now) => doing(db, now, actor, { ...update, machine: update.machine ?? (far ? undefined : hostname()) }));
    return { saved: 'activity' };
}
export function lookAction(p, actor, action, data, ctx, cwd, far = false) {
    switch (action) {
        case 'next': return next(p, actor, data, ctx);
        case 'submit': return submit(p, actor, data, ctx, cwd);
        case 'send': {
            const input = z.looseObject({ task: z.string().optional() }).parse(data);
            return submit(p, actor, { ...(!input.task && { new: true }), ...input }, ctx, cwd, undefined, true);
        }
        case 'answers': return answers(p, actor, data, ctx, far);
        case 'suggest': return suggest(p, actor, data, ctx);
        case 'doing': return reportActivity(p, actor, data, ctx, far);
        case 'list': return list(p, actor, data, ctx);
        case 'show': return show(p, actor, data, ctx, far);
        case 'note': return note(p, actor, data, ctx);
        case 'turn': return turn(p, actor, data, ctx);
        case 'rules': {
            const { rules } = hand(p, actor, ctx, z.strictObject({ place: label.optional() }).parse(data).place, 60000);
            return { rules, next: 'Only the person makes and deletes rules.' };
        }
    }
    check(false, 'UNKNOWN_ACTION');
}
