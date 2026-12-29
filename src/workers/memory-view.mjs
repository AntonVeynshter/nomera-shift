import { createRequire } from 'node:module';
const load = createRequire(import.meta.url);
function attach(p, page, fits) {
    if (!p.knowledge?.enabled || !page.items?.length)
        return page;
    try {
        const { database, options } = load('./knowledge.mjs');
        if (!options(p).briefTokens)
            return page;
        const db = database(p);
        try {
            const { available } = load('./projection.mjs');
            if (!available(db))
                return page;
            const ref = { see: 'knowledge hints', input: 'task = item id' };
            const result = { ...page, knowledgeRef: ref };
            if (fits(result))
                return result;
            const compact = { ...page, knowledgeRef: 'knowledge hints' };
            if (fits(compact))
                return compact;
        }
        finally {
            db.close();
        }
    }
    catch {
        /* Never let an optional index suppress the native continuation. */
    }
    return page;
}
export function readBrief(...args) {
    const { baseBrief } = load('../brief.mjs');
    const [profile, input, actor, ctx, fits] = args;
    // The formatter budgets the full holder view first, then detail pointers and optional hints.
    // Reserve the warning before that choice so it cannot displace the stop or next action.
    const caller = actor?.sessionUuid?.toLowerCase();
    const accepts = (value) => {
        const row = value;
        return caller && row.scope === 'task' && row.assignment === 'live' && row.holder?.sessionUuid?.toLowerCase() === caller
            ? fits({ ...value, worktreeStatus: 'SNAPSHOT_SUPERSEDED' }) : fits(value);
    };
    const page = baseBrief(profile, input, actor, ctx, accepts);
    return attach(profile, page, accepts);
}
export function inspect(...args) {
    const { baseInspection } = load('../inspection.mjs');
    return attach(args[1], baseInspection(...args), args[5]);
}
