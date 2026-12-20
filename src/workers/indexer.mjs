import { available, build } from './projection.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { readValidatedSourceFile } from '../source-read.mjs';
import { listSourcePage } from '../source-list.mjs';
import { atomic, check, digest, execute, integer, label, taskKey, native, reason, reload, row, rows, admin, } from './core.mjs';
import { content, database, entry, get, options, safe, save, refreshSolutions, repairSearch, } from './knowledge.mjs';
function saveDraft(db, p, d) {
    return save(db, p, d.item, d.author, d.origin, undefined, { taskFacts: d.taskFacts });
}
function documents(p) {
    const { files, directories, decisions, adapters } = options(p);
    const paths = new Set([...files, ...decisions, ...adapters.map((x) => x.path)]);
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
function snapshot(p, t) {
    const comments = t.comments ?? [];
    const facts = {
        criterion: t.acceptance,
        origin: t.source,
        dependencies: t.dependencies,
        holder: t.assignment?.holder.name,
        role: t.role,
        resource: t.resource,
        notes: comments.slice(-64).map((c) => [c.text, c.resolution]),
        evidence: t.evidence,
        lastConfirmed: t.lastConfirmed,
        lastVerified: t.lastVerified,
        review: t.currentTechnicalReview,
        blocker: t.blocker,
        run: t.run,
        history: t.runHistory?.slice(-10),
    };
    // Keep the search text bounded without ever slicing a JSON value. Individual
    // comments and events also have their own searchable journal entries.
    let details = JSON.stringify(facts);
    if (details.length > 64000) {
        // Apply the original source restrictions even to notes omitted for space.
        safe(p, facts);
        const compact = { ...facts, notes: [], truncated: true };
        details = JSON.stringify(compact);
        let room = 64000 - details.length;
        for (const note of facts.notes.reverse()) {
            room -= JSON.stringify(note).length + Number(compact.notes.length > 0);
            if (room < 0)
                break;
            compact.notes.unshift(note);
        }
        details = details.length > 64000 ? JSON.stringify({ truncated: true }) : JSON.stringify(compact);
    }
    return {
        taskFacts: {
            dependencies: t.dependencies ?? [],
            resource: t.resource ?? undefined,
            blocker: !!t.blocker,
            review: t.currentTechnicalReview ? { ref: t.currentTechnicalReview.ref } : undefined,
            completed: t.state === 'completed',
            evidence: typeof t.evidence === 'string' ? t.evidence : undefined,
        },
        item: entry.parse({
            id: 'auto:task:' + digest(t.id),
            title: t.title.slice(0, 200),
            source: t.id,
            tasks: [t.id],
            summary: [t.state, t.nextAction, comments.at(-1)?.text].filter(Boolean).join(' ').slice(0, 4000),
            details,
            category: t.blocker || t.run?.state === 'failed' ? 'failure' : 'task',
            observedAt: t.updatedAt,
            role: t.role ?? undefined,
            agent: t.assignment?.holder.name,
            confidence: 'observed',
            evidence: t.evidence
                ? [(typeof t.evidence === 'string' ? t.evidence : JSON.stringify(t.evidence)).slice(0, 200)]
                : [],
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
                    observedAt: ev.at,
                    agent: ev.actor.name,
                    ...(packet && {
                        commit: packet.commit,
                        version: packet.version,
                        evidence: packet.evidence,
                        artifacts: packet.artifacts,
                    }),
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
                add(snapshot(p, t));
            }
            catch (e) {
                skip(e, 'auto:task:' + digest(key));
            }
            for (const ev of page.items)
                if (ev.taskId === key && ev.action === 'comment')
                    try {
                        const comment = t.comments?.find((x) => 'id' in x && x.id === ev.details.commentId);
                        if (!comment) {
                            skip(new Error(), 'auto:comment:' + ev.seq);
                            continue;
                        }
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
                                observedAt: ev.at,
                                agent: ev.actor.name,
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
function failures(db, skipped, refs) {
    for (const ref of refs)
        execute(db, 'DELETE FROM knowledge_gaps WHERE ref=?', ref);
    for (const s of skipped)
        execute(db, 'INSERT OR REPLACE INTO knowledge_gaps VALUES(?,?)', s.ref, s.code);
}
export function coverage(p, actor, input) {
    admin(actor);
    const { after } = z.strictObject({ after: label.optional() }).parse(input);
    const db = database(p);
    try {
        db.exec('BEGIN');
        const seq = cursor(db);
        const { head, total, applicable } = row(db, 'SELECT coalesce(max(seq),0) head,count(*) total,count(task_id) applicable FROM events');
        const missing = " FROM events e WHERE e.task_id IS NOT NULL AND e.seq<=? AND NOT EXISTS(SELECT 1 FROM knowledge_current WHERE id='auto:event:'||e.seq)";
        const gaps = rows(db, `SELECT * FROM (
      SELECT ref,code FROM knowledge_gaps UNION SELECT 'auto:event:'||e.seq,'UNINDEXED'${missing}
      AND NOT EXISTS(SELECT 1 FROM knowledge_gaps WHERE ref='auto:event:'||e.seq)
      UNION SELECT 'auto:comment:'||e.seq,'UNINDEXED' FROM events e WHERE e.operation='comment' AND e.seq<=?
      AND NOT EXISTS(SELECT 1 FROM knowledge_current WHERE id='auto:comment:'||e.seq)
      AND NOT EXISTS(SELECT 1 FROM knowledge_gaps WHERE ref='auto:comment:'||e.seq)
    ) WHERE ref>? ORDER BY ref LIMIT 11`, seq, seq, after ?? '');
        return {
            cursor: seq,
            head,
            lag: Math.max(0, head - seq),
            sequenceHoles: head - total,
            applicable,
            indexed: row(db, "SELECT count(*) n FROM knowledge_current WHERE id GLOB 'auto:event:*'").n,
            gaps: gaps.slice(0, 10),
            nextAfter: gaps.length > 10 ? gaps[9].ref : null,
        };
    }
    finally {
        db.close();
    }
}
export function retry(p, actor, input) {
    admin(actor);
    const { ref, task } = z
        .strictObject({
        ref: z
            .string()
            .regex(/^auto:(?:event|comment):[1-9][0-9]{0,14}$/)
            .optional(),
        task: taskKey.optional(),
    })
        .parse(input);
    check(!!ref !== !!task, 'ONE_REFERENCE_REQUIRED');
    const seq = ref ? Number(ref.split(':')[2]) : 0;
    const key = ref ?? 'auto:task:' + digest(task);
    const db = database(p, true);
    try {
        return atomic(db, () => {
            check(seq <= cursor(db), 'EVENT_NOT_SCANNED');
            const previous = get(db, key);
            const found = scan(p, ref ? seq - 1 : cursor(db), task);
            const d = found.drafts.find((x) => x.item.id === key);
            if (!d) {
                const issue = found.skipped.find((x) => x.ref === key) ?? { ref: key, code: 'SOURCE_UNAVAILABLE' };
                failures(db, [issue], []);
                return issue;
            }
            check(previous?.state !== 'withdrawn', 'ENTRY_WITHDRAWN');
            const saved = saveDraft(db, p, d);
            failures(db, [], [key]);
            return saved;
        });
    }
    finally {
        db.close();
    }
}
// Upgrade pre-projection task snapshots once, using current native authority.
export function upgrade(p, db, limit) {
    const ids = rows(db, `SELECT v.doc FROM knowledge_current c JOIN knowledge_versions v
  ON v.id=c.id AND v.revision=c.revision WHERE c.origin='task' AND json_extract(v.doc,'$.state')='current'
  AND (json_extract(v.doc,'$.observedAt') IS NULL OR
       (json_extract(v.doc,'$.taskFacts') IS NULL AND
         (NOT json_valid(json_extract(v.doc,'$.details')) OR json_array_length(v.doc,'$.evidence')>0)))
  AND NOT EXISTS(SELECT 1 FROM knowledge_gaps WHERE ref=c.id) LIMIT ?`, limit + 1);
    let refreshed = 0;
    if (ids.length)
        atomic(db, () => native(p, (s) => {
            for (const record of ids.slice(0, limit)) {
                const old = JSON.parse(record.doc);
                try {
                    const t = s.getTask(old.source);
                    check(t, 'TASK_NOT_FOUND');
                    const d = snapshot(p, t);
                    safe(p, d);
                    if (saveDraft(db, p, d).changed)
                        refreshed++;
                }
                catch (e) {
                    failures(db, [{ ref: old.id, code: reason(e) }], []);
                }
            }
        }));
    return { refreshed, more: ids.length > limit };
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
            failures(db, skipped, drafts.map((x) => x.item.id));
            for (const d of drafts)
                if (saveDraft(db, p, d).changed)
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
                const owner = opt.decisions.includes(path);
                const kind = owner ? 'decision' : (opt.adapters.find((a) => a.path === path)?.kind ?? 'documentation');
                const previous = rows(db, `SELECT c.id FROM knowledge_current c JOIN knowledge_versions v ON v.id=c.id AND v.revision=c.revision
          WHERE c.origin='file' AND (c.id=? OR c.id GLOB ?) AND json_extract(v.doc,'$.state')='current'
          AND json_extract(v.doc,'$.checksum')=? AND json_extract(v.doc,'$.category')=?`, key, key + ':*', sha256, kind);
                if (previous.length) {
                    for (const { id } of previous)
                        safe(p, get(db, id));
                    for (const { id } of previous)
                        alive.add(id);
                    continue;
                }
                const body = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim();
                check(body.length > 0 && body.length <= 2000000 && !body.includes('\u0000'), 'DOCUMENT_SIZE');
                safe(p, body);
                const parts = [];
                if (kind === 'git') {
                    // An explicit, sanitized log export keeps the repository and hooks outside the reader.
                    for (const line of body.split(/\r?\n/)) {
                        const match = /^([0-9a-f]{40}|[0-9a-f]{64})\t(.+)$/i.exec(line);
                        check(match && parts.length < 4096, 'INVALID_GIT_EXPORT');
                        parts.push({ commit: match[1], text: line });
                    }
                }
                else {
                    for (let offset = 0; offset < body.length;) {
                        let end = Math.min(offset + 64000, body.length);
                        if (end < body.length && /[\uD800-\uDBFF]/.test(body[end - 1]))
                            end--;
                        const text = body.slice(offset, end);
                        if (text.trim())
                            parts.push({ text });
                        offset = end;
                    }
                }
                const docs = parts.map(({ text, commit }, i) => entry.parse({
                    id: i === 0 ? key : key + ':' + i,
                    title: path,
                    files: [path],
                    source: path,
                    summary: text.trim().slice(0, 500),
                    details: text,
                    category: kind,
                    commit,
                    confidence: owner ? 'owner' : 'observed',
                    evidence: [sha256],
                }));
                const changes = atomic(db, () => docs.reduce((n, item) => n + Number(save(db, p, item, 'document index', 'file', sha256).changed), 0));
                written += changes;
                for (const item of docs)
                    alive.add(item.id);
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
        atomic(db, () => {
            execute(db, "DELETE FROM knowledge_gaps WHERE ref GLOB 'auto:file:*'");
            failures(db, skipped.filter((x) => x.ref.startsWith('auto:file:')), []);
        });
        let projection;
        if (available(db)) {
            try {
                const migration = upgrade(p, db, 128);
                const page = build(db, p);
                projection = { ...page, refreshed: migration.refreshed, hasMore: page.hasMore || migration.more };
            }
            catch (e) {
                projection = { error: reason(e) };
            }
        }
        const counts = {};
        for (const issue of skipped)
            counts[issue.code] = (counts[issue.code] ?? 0) + 1;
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
            failures: counts,
            ...(projection && { projection }),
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
