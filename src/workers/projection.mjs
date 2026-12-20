import { z } from 'zod';
import { atomic, native, digest, execute, row, rows } from './core.mjs';
import { current, usable } from './knowledge.mjs';
export const types = [
    'Project',
    'Goal',
    'Task',
    'Agent',
    'Role',
    'Decision',
    'Directive',
    'Handoff',
    'Problem',
    'Solution',
    'Attempt',
    'Tool',
    'Resource',
    'Artifact',
    'File',
    'Commit',
    'Version',
    'Evidence',
    'Review',
    'Test',
    'Environment',
    'KnowledgeEntry',
];
export const relations = [
    'depends_on',
    'blocks',
    'assigned_to',
    'created_by',
    'solved_by',
    'attempted_by',
    'failed_because',
    'uses',
    'produces',
    'verified_by',
    'supported_by',
    'supersedes',
    'contradicts',
    'applies_to',
    'derived_from',
    'related_to',
    'invalidated_by',
];
export const node = z.string().regex(/^[A-Z][A-Za-z0-9_]{0,40}:[^\p{Cc}]{1,256}$/u);
export const link = z.strictObject({
    from: node,
    relation: z.string().regex(/^[a-z][a-z0-9_]{0,48}$/),
    to: node,
});
export const inferred = link.extend({ confidence: z.number().min(0).max(1) });
export const schema = `
CREATE TABLE IF NOT EXISTS memory_docs(id TEXT PRIMARY KEY, rev INTEGER, format INTEGER, hash TEXT);
CREATE TABLE IF NOT EXISTS memory_parts(id TEXT,ord INTEGER, hash TEXT, body TEXT, PRIMARY KEY(id,ord));
CREATE INDEX IF NOT EXISTS memory_chunks ON memory_parts(hash);
CREATE TABLE IF NOT EXISTS memory_edges(id TEXT, a TEXT, rel TEXT, b TEXT, PRIMARY KEY(id,a,rel,b));
CREATE INDEX IF NOT EXISTS memory_forward ON memory_edges(a);
CREATE INDEX IF NOT EXISTS memory_reverse ON memory_edges(b);
CREATE TABLE IF NOT EXISTS memory_cache(space TEXT,hash TEXT,result TEXT,seal TEXT,PRIMARY KEY(space,hash));
CREATE INDEX IF NOT EXISTS memory_cache_hash ON memory_cache(hash);
CREATE TABLE IF NOT EXISTS memory_active(kind TEXT PRIMARY KEY,space TEXT);
CREATE TABLE IF NOT EXISTS memory_queries(space TEXT,hash TEXT,result TEXT,seal TEXT, PRIMARY KEY(space,hash));
`;
export function available(db) {
    return (row(db, "SELECT count(*) n FROM sqlite_schema WHERE name IN ('memory_docs','memory_parts','memory_edges','memory_cache','memory_active','memory_queries')").n === 6);
}
export function forget(db, id) {
    for (const table of ['memory_docs', 'memory_parts', 'memory_edges'])
        if (row(db, 'SELECT 1 FROM sqlite_schema WHERE name=?', table))
            execute(db, 'DELETE FROM ' + table + ' WHERE id=?', id);
}
function prune(db) {
    execute(db, 'DELETE FROM memory_cache WHERE NOT EXISTS (SELECT 1 FROM memory_parts p WHERE p.hash=memory_cache.hash)');
}
export function chunks(body) {
    const parts = [];
    // Stable paragraph boundaries preserve hashes after a local edit.
    for (const block of body.split(/\n\s*\n/u)) {
        let pending = '';
        for (const sentence of new Intl.Segmenter(undefined, { granularity: 'sentence' }).segment(block.trim())) {
            for (const c of sentence.segment) {
                if (pending.length + c.length > 1200) {
                    parts.push(pending);
                    pending = '';
                }
                pending += c;
            }
            if (pending.length >= 750) {
                parts.push(pending);
                pending = '';
            }
        }
        if (pending.trim())
            parts.push(pending);
    }
    return parts;
}
function passageText(d) {
    return [d.title, d.summary, d.details].filter(Boolean).join('\n\n');
}
export function parts(d) {
    return chunks(passageText(d));
}
const kind = {
    decision: 'Decision',
    failure: 'Attempt',
    solution: 'Solution',
    handoff: 'Handoff',
    review: 'Review',
    test: 'Test',
    goal: 'Goal',
    procedure: 'Tool',
    problem: 'Problem',
};
export function structure(p, d) {
    const out = [];
    const entry = 'KnowledgeEntry:' + d.id;
    const root = Object.hasOwn(kind, d.category) ? kind[d.category] + ':' + d.id : entry;
    function add(from, relation, to) {
        const edge = link.safeParse({ from, relation, to });
        if (edge.success && from !== to)
            out.push(edge.data);
    }
    if (root !== entry)
        add(root, 'derived_from', entry);
    add(root, 'applies_to', 'Project:' + p.projectId);
    add(root, 'created_by', 'Agent:' + (d.agent ?? d.author));
    for (const task of d.tasks) {
        const t = 'Task:' + task;
        add(root, 'applies_to', t);
        if (d.category === 'solution')
            add(t, 'solved_by', root);
        if (d.category === 'handoff' && task !== d.tasks[0])
            add(t, 'derived_from', root);
        if (d.role)
            add(t, 'assigned_to', 'Role:' + d.role);
        if (d.agent && d.origin === 'task')
            add(t, 'assigned_to', 'Agent:' + d.agent);
        if (d.origin === 'task') {
            try {
                const x = d.taskFacts ?? JSON.parse(d.details);
                for (const dep of x.dependencies ?? [])
                    add(t, 'depends_on', 'Task:' + dep);
                if (x.resource)
                    add(t, 'uses', 'Resource:' + x.resource);
                if (x.review?.ref)
                    add(t, 'verified_by', 'Review:' + x.review.ref);
                const proof = x.evidence ?? d.evidence[0];
                if (proof && (x.completed ?? d.summary.startsWith('completed ')))
                    add(t, 'produces', 'Evidence:' + proof);
                if (x.blocker)
                    add('Problem:' + d.id, 'blocks', t);
            }
            catch {
                /* Older malformed versions remain historical. Maintenance refreshes the current version. */
            }
        }
    }
    if (d.category === 'history') {
        const action = d.title.split(' ')[0];
        for (const key of d.tasks) {
            if (['claim', 'takeover', 'transfer', 'finish', 'complete', 'verify', 'technical_review'].includes(action))
                add('Attempt:' + d.id, 'attempted_by', 'Agent:' + (d.agent ?? d.author));
            if (action === 'finish' || action === 'complete')
                add('Attempt:' + d.id, 'applies_to', 'Task:' + key);
            if (action === 'technical_review')
                add('Review:' + d.id, 'applies_to', 'Task:' + key);
        }
    }
    if (d.category === 'failure') {
        add(root, 'attempted_by', 'Agent:' + (d.agent ?? d.author));
        add(root, 'failed_because', 'Problem:' + d.id);
    }
    for (const x of d.artifacts)
        add(root, 'produces', 'Artifact:' + x);
    for (const x of d.files)
        add(root, 'uses', 'File:' + x);
    for (const x of d.evidence)
        add(root, 'supported_by', 'Evidence:' + x);
    for (const x of d.related)
        add(root, 'related_to', 'KnowledgeEntry:' + x);
    for (const x of d.contradicts)
        add(root, 'contradicts', 'KnowledgeEntry:' + x);
    if (d.commit)
        add(root, 'derived_from', 'Commit:' + d.commit);
    if (d.version)
        add(root, 'applies_to', 'Version:' + d.version);
    if (d.applies)
        add(root, 'applies_to', 'Environment:' + d.applies);
    if (d.replaces)
        add(root, 'supersedes', 'KnowledgeEntry:' + d.replaces);
    for (const e of d.links ?? [])
        add(e.from, e.relation, e.to);
    return out;
}
export function currentProofs(db, p, allowFiles = true, at) {
    let cache;
    return (d) => usable(db, p, d, allowFiles, () => (cache ??= native(p, (s) => new Set(s
        .handoffs()
        .filter((x) => x.state === 'current')
        .map((x) => 'event:' + x.seq)))), at);
}
export function build(db, p, reset = false, limit = 512) {
    return atomic(db, () => {
        const fresh = !available(db);
        if (reset || fresh) {
            for (const name of ['memory_docs', 'memory_parts', 'memory_edges'])
                db.exec('DROP TABLE IF EXISTS ' + name);
        }
        db.exec(schema);
        ensureQuerySeals(db);
        if (reset) {
            // Reset derived indexes, retaining independently verifiable paid results.
            for (const table of ['memory_cache', 'memory_queries']) {
                // A missing query can trigger a paid recall. Keep its identity even when discarding bad bytes.
                const discard = db.prepare(table === 'memory_queries'
                    ? 'UPDATE memory_queries SET result=NULL,seal=NULL WHERE space=? AND hash=?'
                    : 'DELETE FROM memory_cache WHERE space=? AND hash=?');
                for (const r of db.prepare('SELECT * FROM ' + table).iterate()) {
                    const space = String(r.space), hash = String(r.hash);
                    const data = unpack(r, space, hash, table === 'memory_queries');
                    if (!vector(data) && (table === 'memory_queries' || !extracted.safeParse(data).success))
                        discard.run(space, hash);
                }
            }
        }
        const allowed = currentProofs(db, p);
        const format = 1;
        const restricted = digest([p.knowledge, p.sourceRead]);
        for (const rec of rows(db, `SELECT m.id FROM memory_docs m LEFT JOIN knowledge_current c ON c.id=m.id
   WHERE c.id IS NULL OR c.revision<>m.rev OR m.format<>? OR m.hash<>?`, format, restricted))
            forget(db, rec.id);
        for (const rec of rows(db, 'SELECT v.doc' +
            current +
            `JOIN memory_docs m ON m.id=c.id
   WHERE c.origin IN ('file','worker') OR (c.origin='manual' AND json_extract(v.doc,'$.observedAt') IS NOT NULL) OR json_extract(v.doc,'$.expires') IS NOT NULL OR json_extract(v.doc,'$.category')='handoff'`)) {
            const d = JSON.parse(rec.doc);
            if (allowed(d) !== !!row(db, 'SELECT 1 FROM memory_parts WHERE id=?', d.id))
                forget(db, d.id);
        }
        // Denials do not keep the cursor at the first page forever.
        const batch = rows(db, 'SELECT v.doc' +
            current +
            `LEFT JOIN memory_docs m ON m.id=c.id
   WHERE m.id IS NULL AND json_extract(v.doc,'$.state')='current'
   ORDER BY c.k DESC LIMIT ?`, limit + 1);
        let written = 0, skipped = 0;
        const part = db.prepare('INSERT INTO memory_parts VALUES(?,?,?,?)');
        const edge = db.prepare('INSERT OR IGNORE INTO memory_edges VALUES(?,?,?,?)');
        for (const rec of batch.slice(0, limit)) {
            const d = JSON.parse(rec.doc);
            execute(db, 'INSERT INTO memory_docs VALUES(?,?,?,?)', d.id, d.revision, format, restricted);
            if (!allowed(d)) {
                skipped++;
                continue;
            }
            parts(d).forEach((body, i) => part.run(d.id, i, digest(body), body));
            for (const x of structure(p, d))
                edge.run(d.id, x.from, x.relation, x.to);
            written++;
        }
        // A partial rebuild must not discard paid results that belong to later pages.
        if (batch.length <= limit)
            prune(db);
        return { written, skipped, hasMore: batch.length > limit, format };
    });
}
const extracted = z.array(inferred).max(16);
export function ensureQuerySeals(db) {
    // An old query has no independent integrity evidence. Never bless its current bytes.
    if (!row(db, "SELECT 1 FROM pragma_table_info('memory_queries') WHERE name='seal'"))
        db.exec('ALTER TABLE memory_queries ADD COLUMN seal TEXT');
}
function seal(space, hash, result, query) {
    return digest(query ? ['query', space, hash, result] : [space, hash, result]);
}
function unpack(rec, space, hash, query) {
    if (typeof rec.result !== 'string' || rec.seal !== seal(space, hash, rec.result, query))
        return;
    try {
        return JSON.parse(rec.result);
    }
    catch {
        return;
    }
}
function vector(data, dimensions) {
    if (!Array.isArray(data) ||
        !data.length ||
        data.length > 4096 ||
        (dimensions !== undefined && dimensions !== data.length))
        return false;
    let sum = 0;
    for (const n of data) {
        if (typeof n !== 'number' || !Number.isFinite(n))
            return false;
        sum += n * n;
    }
    // The writer stores normalized float32 coordinates.
    return Math.abs(sum - 1) < 1e-5;
}
export function readVector(rec, space, hash, dimensions, query = false) {
    const data = unpack(rec, space, hash, query);
    return vector(data, dimensions) ? data : undefined;
}
export function validResult(rec, space, hash, dimensions, query = false) {
    return dimensions === 0
        ? extracted.safeParse(unpack(rec, space, hash, false)).success
        : !!readVector(rec, space, hash, dimensions, query);
}
export function cacheRow(db, space, hash, query) {
    const table = query ? 'memory_queries' : 'memory_cache';
    return row(db, 'SELECT * FROM ' + table + ' WHERE space=? AND hash=?', space, hash);
}
export function cached(db, space, hash) {
    const rec = cacheRow(db, space, hash, false);
    return rec && unpack(rec, space, hash, false);
}
export function cache(db, space, hash, data, query = false) {
    const result = JSON.stringify(data);
    const table = query ? 'memory_queries' : 'memory_cache';
    if (query)
        ensureQuerySeals(db);
    execute(db, 'INSERT OR REPLACE INTO ' + table + '(space,hash,result,seal) VALUES(?,?,?,?)', space, hash, result, seal(space, hash, result, query));
}
export function spaceFor(db, kind) {
    return row(db, 'SELECT space FROM memory_active WHERE kind=?', kind)?.space;
}
// Called after retiring a revision and removing its projection in the same writer transaction.
// The revision itself may already be absent from a partially rebuilt index.
export function evict(db, p, retired) {
    if (!available(db) || !row(db, 'SELECT 1 FROM memory_cache LIMIT 1'))
        return;
    const unused = new Map();
    const candidate = db.prepare(`SELECT 1 FROM memory_cache WHERE hash=?
    AND NOT EXISTS (SELECT 1 FROM memory_parts WHERE hash=?) LIMIT 1`);
    for (const body of parts(retired)) {
        const hash = digest(body);
        if (candidate.get(hash, hash))
            unused.set(body, hash);
    }
    if (!unused.size)
        return;
    // A projected copy proves reuse. Check current revisions without parts too.
    // This includes replacements, later pages and newly accessible files skipped by a previous build.
    const allowed = currentProofs(db, p);
    const pending = db.prepare('SELECT v.doc' +
        current +
        `WHERE NOT EXISTS (SELECT 1 FROM memory_parts p WHERE p.id=c.id)
      AND json_extract(v.doc,'$.state')='current'`);
    const candidates = [...unused.keys()];
    for (const rec of pending.iterate()) {
        const doc = JSON.parse(String(rec.doc));
        const text = passageText(doc);
        // Each chunk is a substring. Only segment and check proofs for possible owners.
        if (!candidates.some((body) => text.includes(body)) || !allowed(doc))
            continue;
        for (const body of chunks(text))
            unused.delete(body);
        if (!unused.size)
            return;
    }
    // Encoded queries have their own permissions and lifetime, even for the same text.
    const remove = db.prepare('DELETE FROM memory_cache WHERE hash=?');
    for (const hash of unused.values())
        remove.run(hash);
}
