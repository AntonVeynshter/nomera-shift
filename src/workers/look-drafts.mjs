// Private, unsigned editing data. Nothing here is an action, a receipt or a source of agent feedback.
import { z } from 'zod';
import { createExecutionContext } from '../execution-context.mjs';
import { check, digest, guard, label, reload, taskKey } from './core.mjs';
import { coordinate } from './coordination.mjs';
import { meta, put } from './look-key.mjs';
import { card, marking } from './look.mjs';
import { reviewSchema } from './look-points.mjs';
const prefix = 'shift.look.draft.';
const words = z.string().trim().min(1).max(500).regex(/^[^\p{Cc}]+$/u);
const rule = z.strictObject({ words: words.max(300), place: label.optional(), at: z.int().min(0).max(8) });
const content = z.strictObject({
    do: z.enum(['accept', 'return', 'derive']),
    task: taskKey, look: z.string().regex(/^look-[a-f0-9]{16}$/).optional(),
    words: words.optional(), review: reviewSchema.optional(), marks: marking.optional(),
    always: z.array(rule).min(1).max(9).optional(),
    kind: z.enum(['rule', 'task']).optional(), close: z.boolean().optional(), accept: z.boolean().optional(),
}).refine(a => a.do === 'derive' ? !!a.words && !!a.kind && !a.always :
    !!a.look && a.kind === undefined && a.close === undefined && a.accept === undefined);
const request = z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('list') }),
    z.strictObject({ action: z.literal('save'), id: z.uuid(), data: content, replaces: z.uuid().optional() }),
    z.strictObject({ action: z.literal('discard'), id: z.uuid() }),
]);
// The map is local to this open command. A restart makes interrupted drafts available immediately.
// The short hold keeps another tab from offering a draft while its author can still undo it.
export function pageDrafts(root) {
    const recent = new Map();
    const remember = (id, removed) => {
        recent.set(id, { until: Date.now() + 30000, removed });
    };
    return (input, sent) => {
        for (const [id, r] of recent)
            if (r.until <= Date.now())
                recent.delete(id);
        const a = request.parse(input), p = reload(root);
        if (a.action === 'save') {
            guard(a.data);
            check(!/https?:\/\//i.test(JSON.stringify(a.data)), 'SENSITIVE_CONTENT');
            // A quick undo or a keepalive can reach the server before the save request.
            if (recent.get(a.id)?.removed)
                return { ok: true };
        }
        const result = coordinate(p, a.action !== 'list', createExecutionContext(), (db, now) => {
            const drop = (id) => db.prepare('DELETE FROM meta WHERE key=?').run(prefix + id);
            if (a.action === 'discard') {
                // A successful POST carries only its own draft ID. Check the content as well, so
                // a different answer in another tab cannot clear this draft by accident.
                const saved = sent ? meta(db, prefix + a.id) : undefined;
                if (saved) {
                    const { task, look, do: action, words, review, marks, kind, close, accept, always } = sent;
                    const prior = saved.data;
                    const actual = content.parse({ task: task ?? prior.task, look, do: action, words, review, marks, kind,
                        close, accept, always: always?.map(({ words, place }, i) => ({ words, place, at: prior.always?.[i]?.at })) });
                    check(digest(prior) === digest(actual), 'REQUEST_CONFLICT');
                }
                drop(a.id);
                return { ok: true };
            }
            if (a.action === 'list') {
                const items = [];
                let busy = false;
                const title = db.prepare("SELECT json_extract(json,'$.title') AS title FROM tasks WHERE id=?");
                for (const row of db.prepare("SELECT key,value FROM meta WHERE key GLOB ? ORDER BY json_extract(value,'$.at')").all(prefix + '*')) {
                    const id = String(row.key).slice(prefix.length);
                    if (recent.has(id)) {
                        busy = true;
                        continue;
                    }
                    const saved = JSON.parse(String(row.value)), data = content.parse(saved.data);
                    // A crash between a confirmed write and cleanup must not make a confirmed answer look lost.
                    if (data.do !== 'derive' && !data.always) {
                        const answer = card(db, data.look)?.answer;
                        if (answer && answer.at >= saved.at && answer.choice === data.do &&
                            digest([answer.words, answer.marks, answer.review]) === digest([data.words, data.marks, data.review]))
                            continue;
                    }
                    items.push({ id, title: String(title.get(data.task)?.title ?? ''), data });
                }
                return { ok: true, items, busy };
            }
            const { id, data, replaces } = a;
            check(db.prepare('SELECT 1 FROM tasks WHERE id=?').get(data.task), 'TASK_NOT_FOUND');
            if (data.look)
                check(card(db, data.look)?.task === data.task, 'LOOK_NOT_FOUND');
            const old = meta(db, prefix + id);
            if (old)
                check(digest(old.data) === digest(data), 'REQUEST_CONFLICT');
            else {
                if (replaces) {
                    const prior = meta(db, prefix + replaces);
                    if (prior?.data.task === data.task && prior.data.look === data.look)
                        drop(replaces);
                }
                check(Number(db.prepare('SELECT count(*) AS n FROM meta WHERE key GLOB ?').get(prefix + '*')?.n) < 256, 'DRAFT_LIMIT');
                put(db, prefix + id, { at: now, data });
            }
            return { ok: true };
        });
        if (a.action !== 'list')
            remember(a.id, a.action === 'discard');
        return result;
    };
}
