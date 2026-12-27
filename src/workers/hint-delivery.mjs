import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { z } from 'zod';
import { bytes, atomic, check, execute, integer, label, now, row, task, taskKey } from './core.mjs';
import { options } from './knowledge.mjs';
import { ranked } from './hint-rank.mjs';
const persistent = (h) => h.confidence === 'owner' || h.constraint;
const schema = `CREATE TABLE IF NOT EXISTS deliveries(
  project TEXT, actor TEXT, task TEXT, entry TEXT, revision INTEGER, shown TEXT NOT NULL, vote TEXT,
  PRIMARY KEY(project,actor,task,entry,revision)) WITHOUT ROWID`;
const where = ' WHERE project=? AND actor=? AND task=? AND entry=? AND revision=?';
function ledger(p, actor, taskId, work) {
    const db = new DatabaseSync(join(p.privateRoot, 'hint-delivery.sqlite'), { timeout: 100 });
    try {
        return atomic(db, () => {
            db.exec(schema);
            const key = (item) => [p.projectId, actor.sessionUuid, taskId, item.id, item.revision];
            const get = (item) => row(db, 'SELECT vote FROM deliveries' + where, ...key(item));
            return work(item => !!get(item), item => { execute(db, 'INSERT OR IGNORE INTO deliveries VALUES(?,?,?,?,?,?,NULL)', ...key(item), now()); }, (item, vote) => {
                const prior = get(item);
                check(prior, 'HINT_NOT_DELIVERED');
                check(!prior.vote || prior.vote === vote, 'FEEDBACK_CONFLICT');
                if (!prior.vote)
                    execute(db, 'UPDATE deliveries SET vote=?' + where, vote, ...key(item));
            });
        });
    }
    finally {
        db.close();
    }
}
export function feedback(p, actor, data) {
    options(p);
    const input = z.strictObject({ task: taskKey, id: label, revision: integer(Number.MAX_SAFE_INTEGER, 1),
        vote: z.enum(['helpful', 'irrelevant']) }).parse(data);
    task(p, input.task);
    return ledger(p, actor, input.task, (_seen, _mark, vote) => {
        vote(input, input.vote);
        return { recorded: true, vote: input.vote };
    });
}
function fitHints(list, fits) {
    // Keep the strongest matches. Try a short excerpt before dropping a row.
    for (let count = list.length; count; count--) {
        const rows = list.slice(0, count);
        for (const limit of [200, 96, 48, 24, 12]) {
            const items = rows.map(h => {
                const chars = Array.from(h.summary);
                return chars.length <= limit ? h : { ...h, summary: chars.slice(0, limit).join('') + '…' };
            });
            if (fits(items))
                return items;
        }
    }
    return [];
}
export function requestedHints(p, data) {
    const input = z.strictObject({ task: taskKey }).parse(data);
    const list = ranked(p, task(p, input.task));
    const max = options(p).briefTokens * 3;
    return { items: fitHints(list, items => bytes(items) <= max) };
}
export function candidates(p, t) {
    try {
        return ranked(p, t);
    }
    catch {
        return [];
    }
}
export function deliver(p, actor, id, list, base, fits) {
    if (!list.length)
        return base;
    try {
        const max = options(p).briefTokens * 3;
        const native = base;
        const knowledgeRef = { count: list.length, see: 'knowledge hints' };
        const route = { ...native, knowledgeRef };
        const render = (seen, mark) => {
            const eligible = list.filter(h => persistent(h) || !seen(h));
            let body = native;
            const select = () => fitHints(eligible, items => bytes(items) <= max && fits({ ...body, knowledge: items }));
            let picked = select();
            if (!picked.length && eligible.length && 'scope' in base) {
                // Empty optional display fields can cost more than an owner decision.
                // Leave every gate, warning, operation and plan exactly as returned.
                const optional = new Set(['lastNote', 'lastConfirmed', 'lastVerified', 'evidence', 'currentTechnicalReview', 'resource']);
                body = Object.fromEntries(Object.entries(native).filter(([k, v]) => v !== null || !optional.has(k)));
                picked = select();
            }
            if (!picked.length) {
                // An explicit brief may acknowledge previously supplied IDs. Never repeat their text.
                if (!eligible.length && 'scope' in base) {
                    const knowledge = list.map(({ id, revision }) => ({ id, revision, shown: true }));
                    if (bytes(knowledge) <= max && fits({ ...route, knowledge }))
                        return { ...route, knowledge };
                }
                if (fits(route))
                    return route;
                // Null optional display fields may be omitted, but never shrink a checkpoint.
                const compact = { ...body, knowledgeRef: { count: list.length } };
                return fits(compact) ? compact : base;
            }
            const result = { ...body, knowledge: picked };
            for (const item of picked)
                mark(item);
            return picked.length < list.length && fits({ ...result, knowledgeRef }) ? { ...result, knowledgeRef } : result;
        };
        return actor?.sessionUuid ? ledger(p, actor, id, render) : render(() => false, () => { });
    }
    catch {
        // Suppress uncertain repeat deliveries on ledger failure. Never suppress owner advice.
        const priority = list.filter(persistent);
        if (actor && priority.length)
            return deliver(p, undefined, id, priority, base, fits);
        return base;
    }
}
