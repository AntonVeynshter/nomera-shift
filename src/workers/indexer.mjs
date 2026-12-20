import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { readValidatedSourceFile } from '../source-read.mjs';
import { listSourcePage } from '../source-list.mjs';
import { atomic, check, digest, execute, integer, native, reason, reload, row, rows, } from './core.mjs';
import { content, database, entry, get, options, safe, save, refreshSolutions, repairSearch, } from './knowledge.mjs';
function documents(p) {
    const { files, directories, decisions } = options(p);
    const paths = new Set([...files, ...decisions]);
    for (const path of directories) {
        let offset = 0, snapshot;
        do {
            const page = listSourcePage(p, { path, offset, snapshot, limit: 100 });
            for (const file of page.entries)
                if (file.type === 'file')
                    paths.add(path + '/' + file.name);
            snapshot = page.snapshot;
            offset = page.nextOffset;
            check(paths.size <= 1000, 'INDEX_FILE_LIMIT');
        } while (offset !== null);
    }
    return paths;
}
function snapshot(t) {
    const comments = t.comments ?? [];
    const facts = {
        criterion: t.acceptance,
        notes: comments.slice(-64).map((c) => [c.text, c.resolution]),
        evidence: t.evidence,
        lastConfirmed: t.lastConfirmed,
        lastVerified: t.lastVerified,
        review: t.currentTechnicalReview,
        blocker: t.blocker,
        run: t.run,
        history: t.runHistory?.slice(-10),
    };
    return {
        item: entry.parse({
            id: 'auto:task:' + digest(t.id),
            title: t.title.slice(0, 200),
            source: t.id,
            tasks: [t.id],
            summary: [t.state, t.nextAction, comments.at(-1)?.text].filter(Boolean).join(' ').slice(0, 4000),
            details: JSON.stringify(facts).slice(0, 64000),
            category: t.blocker ? 'failure' : 'task',
            confidence: 'observed',
            evidence: t.evidence ? [JSON.stringify(t.evidence).slice(0, 200)] : [],
        }),
        author: 'task index',
        origin: 'task',
    };
}
function cursor(db) {
    return row(db, "SELECT seq FROM knowledge_cursor WHERE name='history'")?.seq ?? 0;
}
function scan(p, before, selected) {
    const skipped = [];
    function skip(e, ref) {
        skipped.push({ ref, code: reason(e) });
    }
    const page = native(p, (s) => s.events({ afterSeq: before, limit: 128, taskId: selected }));
    const drafts = [], changed = new Set(selected ? [selected] : []);
    const add = (draft) => {
        try {
            safe(p, draft);
            drafts.push(draft);
        }
        catch (e) {
            skip(e, draft.item.id);
        }
    };
    for (const ev of page.items) {
        if (!ev.taskId)
            continue;
        changed.add(ev.taskId);
        try {
            const address = ev.action === 'handoff' ? ev.details.address : null;
            const packet = address && 'result' in address && address.durable ? address : null;
            const details = JSON.stringify(address && !packet ? { kind: address.kind } : ev.details).slice(0, 64000);
            add({
                origin: 'history',
                author: ev.actor.name,
                item: entry.parse({
                    id: 'auto:event:' + ev.seq,
                    source: 'event:' + ev.seq,
                    title: ev.action + ' #' + ev.seq,
                    tasks: packet ? [ev.taskId, ...packet.to] : [ev.taskId],
                    summary: packet?.result ?? (ev.taskId + ' ' + ev.action + ' ' + ev.at).slice(0, 4000),
                    details,
                    category: packet ? 'handoff' : 'history',
                    confidence: 'observed',
                }),
            });
        }
        catch (e) {
            skip(e, 'auto:event:' + ev.seq);
        }
    }
    const roots = new Set(changed);
    native(p, (s) => {
        for (const key of changed) {
            const t = s.getTask(key);
            if (!t)
                continue;
            if (t.source?.startsWith('worker-review:'))
                roots.add(t.source.slice('worker-review:'.length));
            try {
                add(snapshot(t));
            }
            catch (e) {
                skip(e, 'auto:task:' + digest(key));
            }
            for (const ev of page.items)
                if (ev.taskId === key && ev.action === 'comment')
                    try {
                        const comment = t.comments?.find((x) => 'id' in x && x.id === ev.details.commentId);
                        if (!comment)
                            continue;
                        add({
                            origin: 'history',
                            author: ev.actor.name,
                            item: entry.parse({
                                id: 'auto:comment:' + ev.seq,
                                source: 'event:' + ev.seq,
                                title: 'Comment #' + ev.seq,
                                tasks: [key],
                                summary: comment.text.slice(0, 500),
                                details: comment.text.slice(0, 64000),
                                category: 'comment',
                                confidence: 'observed',
                            }),
                        });
                    }
                    catch (e) {
                        skip(e, 'auto:comment:' + ev.seq);
                    }
        }
    });
    return { page, drafts, roots, skipped };
}
// Read-only reproduction also covers older indexes that kept counts alone.
// The reference is an event sequence or a digest, never the source text or path.
export function diagnose(p, input) {
    options(p);
    const q = z
        .strictObject({
        task: z.string().min(1).max(200).optional(),
        after: integer(Number.MAX_SAFE_INTEGER).default(0),
    })
        .parse(input);
    const { page, skipped } = scan(p, q.after, q.task);
    return {
        checked: page.items.length,
        skipped,
        nextAfter: page.hasMore ? page.nextSeq : null,
        ...(q.task && { taskRef: 'auto:task:' + digest(q.task) }),
    };
}
export function index(p) {
    native(p, (s) => s.events({ limit: 1 }));
    const db = database(p, true);
    let written = 0, scanned = 0;
    try {
        const before = cursor(db);
        const { page, drafts, roots, skipped } = scan(p, before);
        const advanced = atomic(db, () => {
            const current = cursor(db);
            // A peer committed this page while we were reading. Never write the stale drafts
            // or terminate a running worker after it has already recovered an assignment.
            if (current > before)
                return current;
            check(before === current, 'INDEX_BUSY');
            repairSearch(db);
            for (const d of drafts)
                if (save(db, p, d.item, d.author, d.origin).changed)
                    written++;
            written += refreshSolutions(db, p, roots);
            if (page.nextSeq !== before)
                execute(db, "INSERT OR REPLACE INTO knowledge_cursor VALUES('history',?)", page.nextSeq);
        });
        if (advanced !== undefined)
            return {
                cursor: advanced,
                hasMore: true,
                events: 0,
                documents: 0,
                written: 0,
                failures: {},
                advancedByPeer: true,
            };
        const opt = options(p), alive = new Set();
        const existing = rows(db, "SELECT id FROM knowledge_current WHERE origin='file'");
        for (const path of documents(p)) {
            const key = 'auto:file:' + digest(path);
            scanned++;
            try {
                const { bytes, sha256 } = readValidatedSourceFile(p, { path });
                const old = get(db, key), owner = opt.decisions.includes(path);
                if (old?.state === 'current' && old.checksum === sha256 && (old.confidence === 'owner') === owner) {
                    safe(p, old);
                    alive.add(key);
                    continue;
                }
                const body = bytes.toString('utf8').trim();
                check(body.length > 0 && body.length <= 64000, 'DOCUMENT_SIZE');
                const item = entry.parse({
                    id: key,
                    title: path,
                    files: [path],
                    source: path,
                    summary: body.slice(0, 500),
                    details: body,
                    category: owner ? 'decision' : 'documentation',
                    confidence: owner ? 'owner' : 'observed',
                    evidence: [sha256],
                });
                if (atomic(db, () => save(db, p, item, 'document index', 'file', sha256)).changed)
                    written++;
                alive.add(key);
            }
            catch (e) {
                skipped.push({ ref: key, code: reason(e) });
            }
        }
        for (const { id } of existing)
            if (!alive.has(id))
                atomic(db, () => {
                    const old = get(db, id);
                    if (old && old.state !== 'missing') {
                        save(db, p, content(old, {
                            state: 'missing',
                            title: 'Unavailable source',
                            summary: 'Missing or inaccessible',
                            details: '',
                            files: [],
                            source: id,
                        }), 'document index', 'file');
                        written++;
                    }
                });
        const failures = {};
        for (const issue of skipped)
            failures[issue.code] = (failures[issue.code] ?? 0) + 1;
        return {
            ...(skipped.length && {
                skipped: skipped.slice(0, 5),
                omitted: Math.max(0, skipped.length - 5),
                after: before,
            }),
            cursor: page.nextSeq,
            hasMore: page.hasMore,
            events: page.items.length,
            documents: scanned,
            written,
            failures,
        };
    }
    finally {
        db.close();
    }
}
export function stop(p) {
    const db = database(p, true);
    try {
        execute(db, "DELETE FROM knowledge_cursor WHERE name='watch'");
        return { stopped: true };
    }
    finally {
        db.close();
    }
}
export async function watch(p, data) {
    const { intervalMs } = z.strictObject({ intervalMs: integer(60000, 250).default(5000) }).parse(data);
    const db = database(p, true), token = Date.now();
    const cancel = new AbortController();
    const interrupt = () => cancel.abort();
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', interrupt);
    let cycles = 0;
    try {
        execute(db, "INSERT OR REPLACE INTO knowledge_cursor VALUES('watch',?)", token);
        while (!cancel.signal.aborted &&
            row(db, "SELECT 1 FROM knowledge_cursor WHERE name='watch' AND seq=?", token)) {
            const page = index(reload(p));
            cycles++;
            if (!page.hasMore)
                await delay(intervalMs, undefined, { signal: cancel.signal }).catch(() => { });
        }
        return { cycles, stopped: true };
    }
    finally {
        process.off('SIGINT', interrupt);
        process.off('SIGTERM', interrupt);
        execute(db, "DELETE FROM knowledge_cursor WHERE name='watch' AND seq=?", token);
        db.close();
    }
}
