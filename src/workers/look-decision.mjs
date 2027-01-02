// A page decision uses the ordinary task transition. The receipt and the extra
// information needed to restore a waiting card commit with that same transition.
import { z } from 'zod';
import { createExecutionContext } from '../execution-context.mjs';
import { check, digest, guard, taskKey } from './core.mjs';
import { coordinate } from './coordination.mjs';
import { activeClosure } from './look-access.mjs';
import { childId, finishPlan, plan, snapshot } from './look-origin.mjs';
import { dismissSuggestion, suggestion } from './look-suggest.mjs';
import { checkRuleSpace } from './look-rules.mjs';
import { read } from './look-media.mjs';
import { reviewSchema, validateReview } from './look-points.mjs';
import { fence, latest, marking, store } from './look.mjs';
import { meta, person, put, signer, token, verified } from './look-key.mjs';
const scope = {
    task: taskKey, revision: z.number().int().positive(), look: z.string().regex(/^look-[a-f0-9]{16}$/).optional(),
    signature: z.string().max(200).optional(),
};
const line = z.string().trim().min(1).max(500).regex(/^[^\p{Cc}]+$/u);
const close = z.strictObject({ do: z.literal('close'), ...scope, words: line.optional() });
export const decision = z.discriminatedUnion('do', [
    close,
    z.strictObject({ do: z.literal('dismiss'), ...scope, proposal: z.string().regex(/^[a-f0-9]{64}$/) }),
    z.strictObject({ do: z.literal('derive'), ...scope, kind: z.enum(['task', 'rule']), words: line,
        close: z.boolean().optional(), accept: z.boolean().optional(), review: reviewSchema.optional(),
        marks: z.union([marking, z.tuple([])]).optional(), picture: z.string().regex(/^[a-f0-9]{64}$/).optional() }),
    z.strictObject({ do: z.literal('restore'), ...scope }),
]);
export const batch = z.strictObject({ do: z.literal('batch'), items: z.array(close).min(1).max(50) });
const closed = 'shift.look.closed.';
export const ledger = 'shift.look.decision.';
export const closure = (db, task) => activeClosure(db, task);
const target = (task, revision, look) => 'task-' + digest([task, revision, look]);
export const taskToken = (p, key, task, revision, look) => token(p, key, target(task, revision, look));
function checkKey(p, db, key) {
    check(digest([key]) === digest([signer(db, p)]), 'OWNER_KEY_INACTIVE');
}
export function decide(p, raw, ctx = createExecutionContext(), marked) {
    const a = decision.parse(raw);
    const { task, revision, look } = a;
    const words = 'words' in a ? a.words : undefined;
    const make = a.do === 'derive' ? a : undefined;
    const extra = make ? { kind: make.kind, close: make.close, accept: make.accept, review: make.review, marks: make.marks, picture: make.picture } :
        a.do === 'dismiss' ? { proposal: a.proposal } : {};
    guard({ words, extra });
    if (make) {
        check(!(make.close && make.accept) && !make.review?.follow, 'INVALID_INPUT');
        if (make.kind === 'rule')
            check(make.words.length >= 3 && make.words.length <= 300, 'INVALID_INPUT');
        check(!make.picture || (marked?.digest === make.picture && make.marks?.length), 'PICTURE_NOT_FOUND');
    }
    const { by, key, action, saved, previous, proposer } = coordinate(p, true, ctx, db => {
        const key = signer(db, p);
        if (key)
            verified(p, key, target(task, revision, look), a.do, words, a.signature, [], extra);
        const by = person(db, p), action = 'page-' + digest([by.sessionUuid, a]).slice(0, 40);
        return { by, key, action, saved: meta(db, ledger + action), previous: closure(db, task), proposer: suggestion(db, task)?.by };
    });
    const result = { task, ...(make?.kind === 'task' && { created: childId(action) }) };
    if (saved) {
        if (make)
            finishPlan(p, action, ctx);
        return { ...result, replayed: true };
    }
    if (make?.kind === 'rule')
        checkRuleSpace(p, make.words, undefined, ctx);
    const save = (db, at, current) => {
        if (make) {
            const from = snapshot(db, task, current, at, { review: make.review, marks: make.marks, marked });
            plan(db, { by, action, kind: make.kind, title: make.words, from, key: digest([key]) });
        }
        put(db, ledger + action, { at, by: by.sessionUuid, ...a });
    };
    if (a.do === 'dismiss' || (make && !make.close && !make.accept)) {
        coordinate(p, true, ctx, (db, at) => {
            checkKey(p, db, key);
            const current = latest(db, task);
            check(look === current?.look &&
                db.prepare("SELECT json_extract(json,'$.revision') AS n FROM tasks WHERE id=?").get(task)?.n === revision, 'TASK_MOVED_ON');
            if (a.do === 'dismiss')
                dismissSuggestion(db, task, a.proposal);
            if (!meta(db, ledger + action))
                save(db, at, current);
        });
        if (make)
            finishPlan(p, action, ctx);
        return result;
    }
    if (make?.accept) {
        const current = coordinate(p, false, ctx, db => latest(db, task));
        check(current && current.look === look && !current.answer && !current.replaced, 'TASK_MOVED_ON');
        if (current.variants)
            validateReview(current, 'accept', make.review, undefined, make.marks);
        else
            validateReview(current, 'accept', { ...make.review, follow: true }, make.words, make.marks);
        for (const media of [current.before, current.after, ...(current.variants ?? []).map(v => v.media)])
            if (media)
                read(p, media);
    }
    const restoring = a.do === 'restore';
    let before;
    store(p, ctx, s => {
        const t = s.getTask(task);
        check(t && t.revision === revision, 'TASK_MOVED_ON');
        before = t;
        const observed = fence(t, by, action);
        if (restoring) {
            check(t.state === 'cancelled' && previous && previous.look === look, 'TASK_MOVED_ON');
            s.reopenTask(task, { reason: 'Restored on the page', nextAction: t.nextAction || t.title }, observed);
        }
        else {
            check(!['cancelled', 'completed'].includes(t.state), 'TASK_MOVED_ON');
            if (make?.accept) {
                check(t.state === 'awaiting_author', 'TASK_MOVED_ON');
                s.recordAuthorAcceptance(task, { decision: 'accepted', evidence: 'look:' + look }, observed);
            }
            else
                s.cancelTask(task, { reason: !make && words || 'Closed on the page' }, observed);
        }
    }, { human: true, restoreWaiting: restoring && previous?.waiting, commit(db, at) {
            checkKey(p, db, key);
            const current = latest(db, task);
            check(current?.look === look, 'NEWER_PICTURE');
            if (make?.accept) {
                check(current && !current.replaced && !current.answer, 'TASK_MOVED_ON');
                put(db, 'shift.look.card.' + look, { ...current, answer: { choice: 'accept', at, by: by.sessionUuid,
                        how: 'page', signed: !!key, signature: make.signature, review: make.review, marks: make.marks, marked,
                        followUp: result.created, decision: action } });
            }
            else if (restoring) {
                check(previous && previous.action === closure(db, task)?.action, 'TASK_MOVED_ON');
                if (previous.waiting)
                    check(current && !current.answer && !current.replaced, 'TASK_MOVED_ON');
                db.prepare('DELETE FROM meta WHERE key=?').run(closed + task);
            }
            else {
                const row = { task, at, by: by.sessionUuid, reason: make ? undefined : words, look, action, revision: revision + 1,
                    waiting: before.state === 'awaiting_author' && !!current && !current.answer && !current.replaced,
                    holder: before.assignment?.holder, author: current?.by, proposer };
                put(db, closed + task, row);
            }
            save(db, at, current);
        } });
    if (make)
        finishPlan(p, action, ctx);
    return result;
}
// Do not roll back other choices because one of the selected tasks changed.
export function closeMany(p, raw) {
    const { items } = batch.parse(raw);
    const failed = [];
    for (const item of items) {
        try {
            decide(p, item);
        }
        catch {
            failed.push(item.task);
        }
    }
    return { ok: true, ...(failed.length && { failed }) };
}
