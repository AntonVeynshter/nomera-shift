// Joins the page with one project. All of it runs inside the person's own foreground command.
import { randomUUID } from 'node:crypto';
import { statSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { createExecutionContext } from '../execution-context.mjs';
import { check, reason, reload } from './core.mjs';
import { coordinate } from './coordination.mjs';
import { addTask, answer, card, cards, raise, say, reopen, recoverFollowUps } from './look.mjs';
import { batch, closeMany, decide, decision } from './look-decision.mjs';
import { overview, detail } from './look-overview.mjs';
import { keepCapture, allCaptures } from './look-capture-store.mjs';
import { intake } from './look-intake.mjs';
import { report } from './look-report.mjs';
import { board } from './look-board.mjs';
import { reviewSchema } from './look-points.mjs';
import { hint } from './look-help.mjs';
import { originMedia, recoverPlans } from './look-origin.mjs';
import { meta, person, signer, verified } from './look-key.mjs';
import { keepMarked, read } from './look-media.mjs';
import { addRule, alike, dropRule, matching, rules } from './look-rules.mjs';
import { serve } from './look-server.mjs';
import { pageDrafts } from './look-drafts.mjs';
import { giveBack, use } from './look-turns.mjs';
import { allQueues, mine } from './queue-state.mjs';
import { still } from './look-view.mjs';
const text = z.string().max(500), name = z.string().min(1).max(200);
const pictureId = z.string().regex(/^[a-f0-9]{64}$/);
const ruling = { words: z.string().max(300), place: name.optional(), signature: z.string().max(200).optional() };
const press = z.discriminatedUnion('do', [
    ...decision.options, batch,
    z.strictObject({ do: z.enum(['accept', 'return']), look: name, words: text.optional(), signature: z.string().max(200).optional(),
        review: reviewSchema.optional(), marks: z.array(z.strictObject({ x: z.number(), y: z.number(), w: z.number(), h: z.number(), t: z.number().optional(), words: z.string().max(200), point: name.optional() })).max(8).optional(),
        picture: z.string().regex(/^[a-f0-9]{64}$/).optional(), always: z.array(z.strictObject(ruling)).max(9).optional() }),
    z.strictObject({ do: z.literal('reopen'), look: name, words: text, signature: z.string().max(200).optional() }),
    z.strictObject({ do: z.literal('rule'), ...ruling }),
    z.strictObject({ do: z.literal('unrule'), id: name, signature: z.string().max(200).optional() }),
    z.strictObject({ do: z.literal('task'), words: text }),
    z.strictObject({ do: z.literal('capture'), words: text, request: z.uuid(), picture: pictureId,
        marked: pictureId.optional(), area: z.strictObject({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }).optional() }),
    z.strictObject({ do: z.literal('top'), task: name }),
    z.strictObject({ do: z.literal('say'), task: name, words: text }),
    z.strictObject({ do: z.enum(['hold', 'free', 'checked']), name }),
]);
// Remarks from this answer that were already made before and are no rule yet.
function repeated(p, look, ctx) {
    return coordinate(p, false, ctx, (db, now, tick) => {
        const mine = card(db, look), told = (c) => [c.answer.words, ...(c.answer.marks ?? []).map(m => m.words)].filter(x => !!x);
        const old = cards(db).filter(c => c.look !== look && c.answer?.choice === 'return').sort((a, b) => b.answer.at - a.answer.at).slice(0, 500).flatMap(told);
        const known = matching(rules(db, now, tick), mine.place);
        return told(mine).filter(w => !known.some(r => alike(r.text, w))).flatMap(words => {
            const before = old.find(o => alike(o, words));
            return before ? [{ words, before }] : [];
        }).slice(0, 2);
    });
}
const shown = (c) => [c.before, c.after, c.answer?.marked, ...(c.variants ?? []).map(v => v.media)].filter(m => !!m);
const listed = (db, now, tick) => rules(db, now, tick).map(({ id, text, place }) => ({ id, text, ...(place && { place }) }));
export async function openPage(root, port, test) {
    recoverFollowUps(root);
    recoverPlans(root);
    let route = '', cached;
    const drawn = new Map(), pending = new Map();
    const you = (ctx) => coordinate(root, true, ctx, db => person(db, root));
    const stamp = (p) => ['', '-wal'].map(end => {
        try {
            const s = statSync(p.dbPath + end);
            return s.size + ':' + s.mtimeMs;
        }
        catch {
            return '';
        }
    }).join('|');
    // While the page is open the person keeps their place: they never have to confirm a turn.
    function keepTurn(p, ctx) {
        const id = coordinate(p, false, ctx, db => meta(db, 'shift.look.human')?.id);
        if (!id)
            return;
        const me = { sessionUuid: id, name: 'Person' };
        const due = coordinate(p, false, ctx, (db, now) => allQueues(db).filter(q => (mine(q.owner, me) && q.owner.until !== null &&
            q.owner.until - now < 6 * 3600000) || (!q.owner && mine(q.line[0], me)) || (q.line.some(e => mine(e, me)) && !q.owner)).map(q => q.name));
        for (const thing of due)
            use(p, me, thing, 'The person uses it', ctx, { person: true });
    }
    let lastOverview;
    let media;
    const phone = intake((bytes, mime, words) => {
        const p = reload(root), picture = keepCapture(p, bytes, mime);
        addTask(p, words, createExecutionContext(), { request: randomUUID(), input: { picture, photo: true } });
        cached = lastOverview = media = undefined;
    }, test);
    const source = {
        phone: phone.control,
        draft: pageDrafts(root),
        usage() { return report(reload(root)); },
        overview(tr) {
            const p = reload(root), mark = tr.lang + stamp(p);
            if (lastOverview?.stamp === mark && Date.now() - lastOverview.at < 20000)
                return lastOverview.view;
            const view = coordinate(p, false, createExecutionContext(), (db, now) => overview(db, now, tr, p));
            lastOverview = { stamp: mark, at: Date.now(), view };
            return view;
        },
        detail(task, tr) {
            const p = reload(root);
            return coordinate(p, false, createExecutionContext(), (db, now) => detail(db, now, route, task, p, tr));
        },
        state(tr) {
            const p = reload(root), now = Date.now();
            let mark = tr.lang + stamp(p);
            // Reading a large project again only makes sense after something was written.
            if (cached && cached.stamp === mark && now - cached.at < 20000)
                return { ...cached.board, now };
            const ctx = createExecutionContext();
            keepTurn(p, ctx);
            const fresh = coordinate(p, false, ctx, (db, at, tick) => {
                const id = meta(db, 'shift.look.human')?.id;
                return { ...board(p, db, at, route, id ? { sessionUuid: id, name: 'Person' } : undefined, tr), rules: listed(db, at, tick) };
            });
            mark = tr.lang + stamp(p);
            cached = { stamp: mark, at: now, board: fresh };
            return fresh;
        },
        shot(digest) {
            const p = reload(root);
            const mark = stamp(p);
            if (!media || media.stamp !== mark || !media.index.has(digest))
                media = { stamp: mark,
                    index: coordinate(p, false, createExecutionContext(), db => new Map([...cards(db).flatMap(shown), ...allCaptures(db), ...originMedia(db)].map(m => [m.digest, m]))) };
            const item = media.index.get(digest);
            return item && { mime: item.mime, bytes: read(p, item) };
        },
        capture(bytes, mime) {
            const item = keepCapture(reload(root), bytes, mime);
            pending.set(item.digest, item);
            return item.digest;
        },
        marked(bytes) {
            const kept = keepMarked(reload(root), bytes);
            drawn.set(kept.digest, kept);
            return kept.digest;
        },
        act(body, tr) {
            const p = reload(root), ctx = createExecutionContext();
            try {
                const a = press.parse(body);
                cached = lastOverview = media = undefined;
                const checkRule = (row) => {
                    coordinate(p, false, ctx, db => {
                        const key = signer(db, p);
                        if (key)
                            verified(p, key, 'rules', row.id ? 'unrule' : 'rule', row.words, row.signature, [], { place: row.place, id: row.id });
                    });
                };
                if (a.do === 'rule' || a.do === 'unrule')
                    checkRule(a);
                if (a.do === 'return')
                    for (const r of a.always ?? [])
                        checkRule(r);
                if (a.do === 'derive')
                    return { ok: true, ...decide(p, a, ctx, a.picture ? drawn.get(a.picture) : undefined) };
                if (a.do === 'batch')
                    return closeMany(p, a);
                if (a.do === 'close' || a.do === 'restore' || a.do === 'dismiss')
                    return { ok: true, ...decide(p, a, ctx) };
                if (a.do === 'accept' || a.do === 'return') {
                    answer(p, { look: a.look, choice: a.do, words: a.words, review: a.review, signature: a.signature, marks: a.marks, marked: a.picture ? drawn.get(a.picture) : undefined }, 'page', ctx);
                    if (a.do === 'accept')
                        return { ok: true };
                    // The answer is safe by now. A rule that could not be saved must not look like a lost answer.
                    try {
                        for (const r of a.always ?? [])
                            addRule(p, you(ctx), r.words, r.place, ctx);
                    }
                    catch (e) {
                        return { ok: true, say: tr('ruleFailed') + (tr.lang === 'en' ? ' ' + (hint(reason(e)) ?? '') : '') };
                    }
                    const suggest = repeated(p, a.look, ctx);
                    return { ok: true, ...(suggest.length && { suggest }) };
                }
                else if (a.do === 'reopen')
                    reopen(p, { look: a.look, words: a.words, signature: a.signature }, ctx);
                else if (a.do === 'rule')
                    addRule(p, you(ctx), a.words, a.place, ctx);
                else if (a.do === 'unrule')
                    dropRule(p, you(ctx), a.id, ctx);
                else if (a.do === 'task')
                    addTask(p, a.words, ctx);
                else if (a.do === 'capture') {
                    const picture = pending.get(a.picture), marked = a.marked ? pending.get(a.marked) : undefined;
                    check(picture && (!a.marked || marked), 'PICTURE_NOT_FOUND');
                    addTask(p, a.words, ctx, { request: a.request, input: { picture, marked, area: a.area } });
                }
                else if (a.do === 'top')
                    raise(p, a.task, ctx);
                else if (a.do === 'say')
                    say(p, a.task, a.words, ctx);
                else if ('name' in a) {
                    if (a.do === 'free')
                        giveBack(p, you(ctx), ctx, a.name);
                    else
                        use(p, you(ctx), a.name, 'The person uses it', ctx, { person: true, checked: a.do === 'checked' });
                }
                return { ok: true };
            }
            catch (e) {
                const code = reason(e);
                const messages = {
                    SIGNATURE_REQUIRED: 'needsSignature', SIGNATURE_WRONG: 'wrongSignature', OWNER_KEY_INACTIVE: 'inactive',
                    SENSITIVE_CONTENT: 'protected', ALREADY_ANSWERED: 'already', TASK_MOVED_ON: 'moved', NEWER_PICTURE: 'moved',
                    WORDS_NEEDED: 'sayText', FOLLOW_WORDS: 'newTaskFirst', CHOOSE_VARIANT: 'chooseVersion',
                    PICTURE_CHANGED: 'damaged', PICTURE_NOT_FOUND: 'damaged', INVALID_INPUT: 'checkInput',
                };
                const phrase = messages[code];
                return { ok: false, say: tr.lang === 'en' && hint(code) || tr(phrase ?? 'saveFailed') };
            }
        },
    };
    const web = await serve(source, port);
    route = new URL(web.url).pathname;
    let closing;
    const stop = () => closing ??= phone.close();
    return { url: web.url, close() { void stop(); web.close(); }, closed: web.closed.then(stop) };
}
// What the person still keeps for themselves when the page closes.
export function kept(p) {
    return coordinate(p, false, createExecutionContext(), db => {
        const id = meta(db, 'shift.look.human')?.id;
        return id ? allQueues(db).filter(q => mine(q.owner, { sessionUuid: id, name: '' })).map(q => q.name) : [];
    });
}
// A copy to look at elsewhere. It never replaces a file and cannot answer.
export function savePage(p, file, ctx = createExecutionContext()) {
    const { b, media } = coordinate(p, false, ctx, (db, now) => ({ b: board(p, db, now, ''),
        media: new Map(cards(db).flatMap(shown).map(m => [m.digest, m])) }));
    let room = 64 * 1024 * 1024;
    const inside = (s) => {
        const m = media.get(s.src.slice(-64));
        const header = 'data:' + m.mime + ';base64,';
        room -= header.length + 4 * Math.ceil(m.bytes / 3);
        check(room >= 0, 'COPY_TOO_LARGE');
        return { ...s, src: header + read(p, m).toString('base64') };
    };
    const waiting = b.waiting.map(w => ({ ...w, lastShot: undefined, ...(w.after && { after: inside(w.after) }),
        ...(w.before && { before: inside(w.before) }),
        ...(w.variants && { variants: w.variants.map(v => ({ name: v.name, shot: inside(v.shot) })) }) }));
    writeFileSync(file, still({ ...b, waiting }), { flag: 'wx', mode: 0o600 });
    return waiting.length;
}
