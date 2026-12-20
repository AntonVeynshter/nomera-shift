import { nominal } from './inflection.mjs';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { hashConfinedArtifact } from '../artifacts.mjs';
import { readValidatedSourceFile } from '../source-read.mjs';
import { admin, atomic, bytes, check, digest, execute, guard, integer, label, native, reload, now, row, rows, task, taskKey, text, } from './core.mjs';
export const categories = [
    'decision',
    'solution',
    'failure',
    'architecture',
    'research',
    'procedure',
    'constraint',
    'domain',
];
const refs = z.array(label).max(64).default([]);
const settings = z.strictObject({
    enabled: z.literal(true),
    files: refs,
    directories: refs,
    decisions: refs,
    briefTokens: integer(4096, 0).default(650),
    limit: integer(5, 1).default(4),
    autoIndex: z.boolean().default(false),
    redact: z.array(label).max(64).default([]),
});
export function options(p) {
    check(p.knowledge?.enabled, 'KNOWLEDGE_DISABLED');
    return settings.parse(p.knowledge);
}
export const entry = z.strictObject({
    id: label,
    title: label,
    summary: text,
    details: z.string().max(64000).default(''),
    category: label,
    source: label,
    tasks: z.array(taskKey).max(64).default([]),
    files: refs,
    artifacts: refs,
    evidence: refs,
    related: refs,
    contradicts: refs,
    version: label.optional(),
    commit: label.optional(),
    applies: label.optional(),
    topic: label.optional(),
    claim: label.optional(),
    confidence: z.enum(['hypothesis', 'observed', 'confirmed', 'owner']).default('hypothesis'),
    state: z.enum(['current', 'superseded', 'withdrawn', 'missing', 'pending']).default('current'),
    replaces: label.optional(),
    expires: z.iso.datetime().optional(),
});
const schema = `
CREATE TABLE IF NOT EXISTS knowledge_versions(
 id TEXT NOT NULL,revision INTEGER NOT NULL,doc TEXT NOT NULL,hash TEXT NOT NULL,
 PRIMARY KEY(id,revision));
CREATE TABLE IF NOT EXISTS knowledge_current(
 k INTEGER PRIMARY KEY,id TEXT UNIQUE NOT NULL,revision INTEGER NOT NULL,topic TEXT,origin TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS knowledge_topic ON knowledge_current(topic);
CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_search USING fts5(title,summary,body,refs,tokenize='unicode61 remove_diacritics 2');
CREATE TABLE IF NOT EXISTS knowledge_cursor(name TEXT PRIMARY KEY,seq INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS knowledge_signals(seq INTEGER PRIMARY KEY,id TEXT,revision INTEGER);
`;
export const current = ' FROM knowledge_current c JOIN knowledge_versions v ON v.id=c.id AND v.revision=c.revision ';
export function database(p, write = false) {
    options(p);
    const db = new DatabaseSync(p.dbPath, {
        readOnly: !write,
        timeout: write ? 1200 : 60,
        allowExtension: false,
    });
    try {
        check(row(db, "SELECT value FROM meta WHERE key='projectId'")?.value === p.projectId, 'PROJECT_MISMATCH');
        if (write)
            atomic(db, () => {
                const missing = !row(db, "SELECT 1 FROM sqlite_schema WHERE name='knowledge_search'");
                db.exec(schema);
                if (missing)
                    rebuildSearch(db);
            });
        return db;
    }
    catch (e) {
        db.close();
        throw e;
    }
}
export const get = (db, key) => {
    const prior = row(db, 'SELECT v.doc,v.hash' + current + 'WHERE c.id=?', key);
    return prior && JSON.parse(prior.doc);
};
export function safe(p, data) {
    guard(data);
    const body = JSON.stringify(data).toLowerCase();
    check(!options(p).redact.some((s) => body.includes(s.toLowerCase())), 'CONFIDENTIAL_CONTENT');
}
export function validFile(p, d) {
    if (d.origin !== 'file')
        return true;
    const opt = options(p);
    if (d.confidence === 'owner' && !opt.decisions.includes(d.source))
        return false;
    if (![...opt.files, ...opt.decisions].includes(d.source) &&
        !opt.directories.some((dir) => d.source.startsWith(dir + '/') && !d.source.slice(dir.length + 1).includes('/')))
        return false;
    try {
        return readValidatedSourceFile(p, { path: d.source }).sha256 === d.checksum;
    }
    catch {
        return false;
    }
}
function terms(content) {
    return [
        ...new Set(content
            .normalize('NFKC')
            .toLowerCase()
            .match(/[\p{L}\p{N}]+/gu) ?? []),
    ].filter((x) => x.length <= 96);
}
// The current row and its FTS projection always change in the same transaction.
export function save(db, p, input, author, origin, checksum) {
    const clean = entry.parse(input);
    safe(p, { clean, author });
    const hash = digest([clean, origin, checksum]);
    const prior = row(db, 'SELECT v.doc,v.hash' + current + 'WHERE c.id=?', clean.id);
    const old = prior && JSON.parse(prior.doc);
    if (prior?.hash === hash)
        return { id: clean.id, revision: old.revision, changed: false };
    check(!old || old.origin === origin, 'RESERVED_ENTRY');
    const doc = {
        ...clean,
        revision: (old?.revision ?? 0) + 1,
        author,
        origin,
        at: now(),
        checksum,
    };
    execute(db, 'INSERT INTO knowledge_versions VALUES(?,?,?,?)', doc.id, doc.revision, JSON.stringify(doc), hash);
    const k = row(db, `INSERT INTO knowledge_current(id,revision,topic,origin) VALUES(?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,topic=excluded.topic RETURNING k`, doc.id, doc.revision, doc.topic ?? null, origin).k;
    execute(db, 'DELETE FROM knowledge_search WHERE rowid=?', k);
    if (doc.state === 'current') {
        projectSearch(db, k, doc);
        if (doc.category === 'decision' && doc.confidence === 'owner')
            execute(db, 'INSERT INTO knowledge_signals(id,revision) VALUES(?,?)', doc.id, doc.revision);
    }
    return { id: doc.id, revision: doc.revision, changed: true };
}
function projectSearch(db, k, doc) {
    execute(db, 'INSERT INTO knowledge_search(rowid,title,summary,body,refs) VALUES(?,?,?,?,?)', k, doc.title.normalize('NFKC'), doc.summary.normalize('NFKC'), doc.details.normalize('NFKC'), [
        doc.id,
        doc.category,
        doc.topic,
        doc.claim,
        doc.version,
        doc.commit,
        doc.source,
        doc.applies,
        ...doc.files,
        ...doc.artifacts,
        ...doc.related,
        ...doc.tasks,
        ...doc.evidence,
    ]
        .join(' ')
        .normalize('NFKC'));
}
// Repair the derived index from current versions only. No signal or revision is replayed.
function rebuildSearch(db) {
    execute(db, 'DELETE FROM knowledge_search');
    for (const rec of db
        .prepare('SELECT c.k, v.doc' + current + "WHERE json_extract(v.doc,'$.state')='current'")
        .iterate()) {
        projectSearch(db, Number(rec.k), JSON.parse(String(rec.doc)));
    }
}
export function repairSearch(db) {
    // A deleted FTS row is not a new task event. Compare row identities, including unchanged files.
    if (row(db, 'SELECT c.k' +
        current +
        "LEFT JOIN knowledge_search f ON f.rowid=c.k WHERE f.rowid IS NULL AND json_extract(v.doc,'$.state')='current' LIMIT 1"))
        rebuildSearch(db);
}
export function content(d, patch) {
    const { revision, author, at, origin, checksum, ...rest } = d;
    return entry.parse({ ...rest, ...patch });
}
const query = z.strictObject({
    q: z.string().max(4096).default(''),
    task: taskKey.optional(),
    version: label.optional(),
    category: label.optional(),
    related: label.optional(),
    applies: label.optional(),
    limit: integer(50, 1).default(5),
});
const live = (d) => d.state === 'current' && (!d.expires || Date.parse(d.expires) > Date.now());
// The task store is authoritative even in the gap between creating a native
// correction and storing the worker receipt. Read the original and its fixes
// from one SQLite snapshot, without depending on an enabled AI service.
function solutionProof(db, p, root) {
    const chain = rows(db, `SELECT json FROM tasks WHERE id=? OR
    (id GLOB 'issue-*' AND json_extract(json,'$.source')=?) ORDER BY id<>?,rowid`, root, 'worker-review:' + root, root).map((x) => JSON.parse(x.json));
    if (chain[0]?.id !== root ||
        chain.length > 64 ||
        !chain.every((x) => x.state === 'completed' && x.lastConfirmed && x.lastVerified && typeof x.evidence === 'string'))
        return;
    const artifacts = [];
    let rationale;
    for (const t of chain) {
        const review = t.currentTechnicalReview;
        if (String(t.evidence).startsWith('review:') && !review)
            return;
        if (review) {
            if (review.decision !== 'accepted' || review.ref !== t.evidence)
                return;
            const { ref, sha256 } = review.artifact;
            try {
                if (hashConfinedArtifact(p.resolvedArtifactRoots?.length ? p : reload(p), ref).sha256 !== sha256)
                    return;
            }
            catch {
                return;
            }
            artifacts.push(ref);
            rationale = review.rationale;
        }
    }
    const evidence = chain.map((t) => String(t.evidence));
    return {
        tasks: chain.map((t) => t.id),
        source: evidence.at(-1),
        evidence,
        artifacts,
        summary: (rationale ? 'Accepted review: ' + rationale : 'Verified task: ' + chain[0].title).slice(0, 2000),
    };
}
function proofMatches(db, p, d, currentDeliveries) {
    if (d.origin === 'history' && d.category === 'handoff') {
        if (currentDeliveries)
            return currentDeliveries().has(d.source);
        return native(p, (store) => store.handoffs().some((x) => 'event:' + x.seq === d.source && x.state === 'current'));
    }
    if (d.origin !== 'worker' || d.category !== 'solution')
        return true;
    const proof = d.tasks[0] && solutionProof(db, p, d.tasks[0]);
    return !!proof && digest([d.tasks, d.evidence]) === digest([proof.tasks, proof.evidence]);
}
export function storeSolution(db, p, root, title, author, details) {
    const id = 'worker:' + digest(['solution', root]);
    const prior = get(db, id);
    if (prior && !['pending', 'current'].includes(prior.state))
        return false;
    const proof = solutionProof(db, p, root);
    if (!proof && prior)
        return false;
    if (proof && prior && digest([prior.tasks, prior.evidence]) === digest([proof.tasks, proof.evidence]))
        return false;
    const record = entry.parse({
        id,
        title: title.slice(0, 200),
        category: 'solution',
        ...(proof
            ? { ...proof, confidence: 'confirmed', details }
            : {
                state: 'pending',
                confidence: 'observed',
                source: root,
                tasks: [root],
                summary: 'Native confirmation pending',
                details,
            }),
    });
    return save(db, p, record, author, 'worker').changed;
}
// Closing or reopening a correction does not require another model payment.
export function refreshSolutions(db, p, changed) {
    let count = 0;
    for (const root of changed) {
        const prior = get(db, 'worker:' + digest(['solution', root]));
        if (prior && storeSolution(db, p, root, prior.title, prior.author, ''))
            count++;
    }
    return count;
}
export function usable(db, p, d, allowFiles = true, currentDeliveries) {
    if (!live(d) ||
        (d.origin === 'file' && allowFiles !== true && (!allowFiles || !allowFiles.includes(d.source))) ||
        !validFile(p, d) ||
        !proofMatches(db, p, d, currentDeliveries))
        return false;
    try {
        safe(p, d);
        return true;
    }
    catch {
        return false;
    }
}
function conflicts(db, p, d, allowFiles = true) {
    const candidates = rows(db, 'SELECT v.doc' +
        current +
        `WHERE c.id<>? AND (c.topic=? OR (c.origin='manual' AND EXISTS (SELECT 1 FROM json_each(v.doc,'$.contradicts') WHERE value=?)))`, d.id, d.topic ?? null, d.id);
    const linked = d.contradicts.flatMap((id) => {
        const other = get(db, id);
        return other && other.id !== d.id ? [other] : [];
    });
    const found = candidates
        .map((r) => JSON.parse(r.doc))
        .concat(linked)
        .filter((o) => usable(db, p, o, allowFiles) &&
        (o.contradicts.includes(d.id) ||
            d.contradicts.includes(o.id) ||
            (o.claim && d.claim && o.claim !== d.claim)) &&
        (!o.applies || !d.applies || o.applies === d.applies));
    return [...new Set(found.map((o) => o.id))];
}
export function search(db, p, request, excludeTask, allowFiles = true) {
    const f = query.parse(request), words = terms(f.q).slice(0, 32);
    const stems = [...new Set(words.map(nominal).filter((s) => !!s))];
    if (!words.length && f.q.trim())
        return [];
    const args = [], clauses = [];
    if (words.length) {
        clauses.push('knowledge_search MATCH ?');
        args.push(words.map((w) => '"' + w + '"').join(' OR '));
    }
    for (const key of ['version', 'category'])
        if (f[key]) {
            clauses.push("json_extract(v.doc,'$." + key + "')=?");
            args.push(f[key]);
        }
    for (const [field, value] of [
        ['tasks', f.task],
        ['related', f.related],
    ])
        if (value) {
            clauses.push("EXISTS(SELECT 1 FROM json_each(v.doc,'$." + field + "') WHERE value=?)");
            args.push(value);
        }
    if (f.applies) {
        clauses.push("coalesce(json_extract(v.doc,'$.applies'),?)=?");
        args.push(f.applies, f.applies);
    }
    const sql = 'SELECT v.doc' +
        current +
        'JOIN knowledge_search ON knowledge_search.rowid=c.k ' +
        (clauses.length ? 'WHERE ' + clauses.join(' AND ') : '') +
        (words.length
            ? ' ORDER BY bm25(knowledge_search,8,4,1,6)'
            : " ORDER BY json_extract(v.doc,'$.at') DESC") +
        ',c.k LIMIT 128 OFFSET ?';
    // Recheck the journal once per search, without retaining anything between requests.
    let liveSources;
    const currentDeliveries = () => (liveSources ??= native(p, (store) => new Set(store
        .handoffs()
        .filter((d) => d.state === 'current')
        .map((d) => 'event:' + d.seq))));
    const ranked = [];
    // A separate fallback protects exact hits from being displaced by a large prefix set.
    for (const expand of stems.length ? [false, true] : [false]) {
        if (expand) {
            if (ranked.length >= f.limit)
                break;
            args[0] = '(' + stems.map((s) => '"' + s + '"*').join(' OR ') + ') NOT (' + args[0] + ')';
        }
        for (let offset = 0;; offset += 128) {
            const hits = rows(db, sql, ...args, offset);
            ranked.push(...hits.flatMap((r, i) => {
                const d = JSON.parse(r.doc);
                if (!usable(db, p, d, allowFiles, currentDeliveries) ||
                    (excludeTask && ['history', 'task'].includes(d.origin) && d.tasks.includes(excludeTask)))
                    return [];
                const hay = [
                    d.title,
                    d.summary,
                    d.details,
                    d.id,
                    d.source,
                    d.claim,
                    d.topic,
                    d.commit,
                    d.version,
                    ...d.tasks,
                    ...d.files,
                    ...d.related,
                    ...d.artifacts,
                    ...d.evidence,
                    d.category,
                    d.applies,
                ]
                    .join(' ')
                    .normalize('NFKC')
                    .toLowerCase();
                const tokens = stems.length ? new Set(terms(hay)) : undefined;
                const inflected = expand ? new Set([...tokens].map(nominal)) : undefined;
                const matches = words.filter((w) => {
                    if (!tokens)
                        return hay.includes(w);
                    if (tokens.has(w))
                        return true;
                    const stem = nominal(w);
                    return !!stem && !!inflected?.has(stem);
                });
                if (expand && !matches.length)
                    return [];
                if (excludeTask &&
                    words.length &&
                    !matches.some((w) => w.length >= 4 || /\d/.test(w) || /[^\x00-\x7F]/.test(w)))
                    return [];
                if (excludeTask && d.category === 'history')
                    return [];
                const score = matches.length * 6 +
                    { owner: 16, confirmed: 10, observed: 2, hypothesis: 0 }[d.confidence] +
                    (f.applies && d.applies === f.applies ? 4 : 0) +
                    (d.category === 'solution' ? 2 : 0) +
                    1 / (1 + Math.max(0, Date.now() - Date.parse(d.at)) / 86400000) -
                    Math.min(i + offset, 128) / 64;
                return [{ d, score, exact: Number(!expand) }];
            }));
            if (hits.length < 128 || ranked.length >= f.limit)
                break;
        }
    }
    return ranked
        .sort((a, b) => b.exact - a.exact || b.score - a.score)
        .slice(0, f.limit)
        .map(({ d }) => ({
        id: d.id,
        revision: d.revision,
        title: d.title,
        summary: d.summary,
        category: d.category,
        source: d.source,
        confidence: d.confidence,
        applies: d.applies,
        version: d.version,
        conflicts: conflicts(db, p, d, allowFiles),
        related: d.related,
    }));
}
export function suggestions(p, t) {
    let db;
    try {
        const opt = options(p);
        if (!opt.briefTokens)
            return [];
        db = database(p);
        const stop = new Set('with that this from into when then only check task project using should have after before test tests the for and are was will this error issue failed check file fix work update'.split(' '));
        // Keep title terms first, within the same limits as an explicit search.
        // A long plan must not turn a valid title hit into a swallowed parse error.
        const words = [];
        let q = '';
        for (const word of terms([t.title, t.blocker, t.nextAction].filter(Boolean).join(' '))) {
            if ((word.length <= 2 && !/^f\d$/.test(word)) || stop.has(word))
                continue;
            if (words.length === 32)
                break;
            const next = q ? q + ' ' + word : word;
            if (next.length > 4096)
                continue;
            words.push(word);
            q = next;
        }
        if (!q)
            return [];
        const list = search(db, p, { q, limit: opt.limit }, t.id);
        const max = Math.min(8192, opt.briefTokens * 3);
        const output = [];
        for (const hit of list) {
            const item = {
                id: hit.id,
                summary: '',
                confidence: hit.confidence,
                ...(hit.conflicts.length ? { conflict: true } : {}),
            };
            if (bytes([...output, item]) > max)
                continue;
            // JSON escaping and UTF-8 bytes, not UTF-16 length, define the budget.
            // Code-point slicing also avoids a dangling surrogate in the short hint.
            const chars = Array.from(hit.summary);
            let low = 0, high = Math.min(chars.length, Math.floor(max / list.length / 2));
            while (low < high) {
                const middle = Math.ceil((low + high) / 2);
                item.summary = chars.slice(0, middle).join('');
                if (bytes([...output, item]) <= max)
                    low = middle;
                else
                    high = middle - 1;
            }
            item.summary = chars.slice(0, low).join('');
            output.push(item);
        }
        return output;
    }
    catch {
        return [];
    }
    finally {
        db?.close();
    }
}
export function knowledge(p, actor, action, input) {
    const write = ['init', 'put', 'withdraw'].includes(action);
    if (write)
        admin(actor);
    native(p, (s) => s.events({ limit: 1 }));
    const db = database(p, write);
    try {
        if (!write && !row(db, "SELECT 1 FROM sqlite_schema WHERE name='knowledge_current'")) {
            if (action === 'search')
                return { items: [] };
            check(false, 'ENTRY_NOT_FOUND');
        }
        if (action === 'init')
            return { categories };
        if (action === 'hints') {
            const arg = z.strictObject({ task: taskKey }).parse(input);
            return { items: suggestions(p, task(p, arg.task)) };
        }
        if (action === 'search')
            return { items: search(db, p, input) };
        if (action === 'put' || action === 'withdraw') {
            const arg = z
                .strictObject({
                item: entry.optional(),
                id: label.optional(),
                expected: integer(Number.MAX_SAFE_INTEGER),
            })
                .parse(input);
            const key = action === 'put' ? arg.item?.id : arg.id;
            check(key && !key.startsWith('auto:') && (action === 'withdraw' || !key.startsWith('worker:')), 'RESERVED_ENTRY');
            if (arg.item)
                for (const t of arg.item.tasks)
                    task(p, t);
            return atomic(db, () => {
                const prior = get(db, key);
                check((prior?.revision ?? 0) === arg.expected, 'REVISION_CONFLICT');
                if (action === 'withdraw') {
                    check(prior, 'ENTRY_NOT_FOUND');
                    return save(db, p, content(prior, { state: 'withdrawn' }), actor.name, prior.origin);
                }
                const item = arg.item;
                check(item.state === 'current' &&
                    (!['owner', 'confirmed'].includes(item.confidence) || item.evidence.length), 'EVIDENCE_REQUIRED');
                if (item.replaces) {
                    const old = get(db, item.replaces);
                    check(old &&
                        old.id !== key &&
                        (old.origin === 'manual' || old.origin === 'worker') &&
                        live(old) &&
                        (old.confidence !== 'owner' || item.confidence === 'owner'), 'REPLACEMENT_REFUSED');
                    save(db, p, content(old, { state: 'superseded', related: [...old.related, key] }), actor.name, old.origin);
                }
                return save(db, p, item, actor.name, 'manual');
            });
        }
        const a = z.strictObject({ id: label, revision: integer(1e9, 1).optional() }).parse(input);
        const latest = get(db, a.id);
        check(latest, 'ENTRY_NOT_FOUND');
        if (action === 'history')
            return {
                items: rows(db, 'SELECT doc FROM knowledge_versions WHERE id=? ORDER BY revision DESC LIMIT 100', a.id).map((r) => {
                    const { revision, at, author, state } = JSON.parse(r.doc);
                    return { revision, at, author, state };
                }),
            };
        check(action === 'show' || action === 'sources', 'UNKNOWN_ACTION');
        const r = row(db, 'SELECT doc FROM knowledge_versions WHERE id=? AND revision=?', a.id, a.revision ?? latest.revision);
        check(r, 'ENTRY_NOT_FOUND');
        const item = JSON.parse(r.doc);
        if (!validFile(p, item))
            return { id: item.id, state: 'missing-or-changed', revision: item.revision };
        safe(p, item);
        if (action === 'sources')
            return {
                source: item.source,
                tasks: item.tasks,
                files: item.files,
                evidence: item.evidence,
                checksum: item.checksum,
            };
        return {
            item,
            conflicts: conflicts(db, p, item),
            current: usable(db, p, item) && item.revision === latest.revision,
        };
    }
    finally {
        db.close();
    }
}
export function enrich(hints, base, fits) {
    for (const size of [Infinity, 128, 64, 32]) {
        if (!hints.length)
            return base;
        const compact = hints.map((h) => {
            const item = h;
            return { ...item, summary: item.summary.slice(0, size) };
        });
        while (compact.length >= Math.min(3, hints.length) || (size === 32 && compact.length > 0)) {
            const { knowledgeRef, ...rest } = base;
            const value = { ...rest, knowledge: compact, ...(compact.length < hints.length && { knowledgeRef }) };
            if (fits(value))
                return value;
            compact.pop();
        }
    }
    return base;
}
