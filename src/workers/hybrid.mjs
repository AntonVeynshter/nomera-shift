import { z } from 'zod';
import { admin, check, digest, integer, reason, label, native, row, rows, taskKey, } from './core.mjs';
import { conflictLookup, snapshot, database, get, safe, search, searchScope, terms, } from './knowledge.mjs';
import { applicable, editions } from './directive-view.mjs';
import { available, build, cached, cacheRow, readVector, inferred, node, spaceFor, structure, } from './projection.mjs';
import { nominal } from './inflection.mjs';
const filters = {
    project: label.optional(),
    task: taskKey.optional(),
    role: label.optional(),
    agent: label.optional(),
    asOf: z.iso.datetime().optional(),
    since: z.iso.datetime().optional(),
    category: label.optional(),
    targetVersion: label.optional(),
    status: z
        .enum(['current', 'hypothesis', 'confirmed', 'owner', 'observed', 'failure', 'conflict'])
        .optional(),
    version: label.optional(),
    applies: label.optional(),
    source: label.optional(),
};
const query = z.strictObject({
    ...filters,
    q: z.string().max(4096).default(''),
    limit: integer(50, 1).default(5),
    mode: z.enum(['hybrid', 'fts', 'vector', 'graph', 'knowledge']).default('hybrid'),
    compact: z.boolean().default(false),
    seed: node.optional(),
    context: taskKey.optional(),
    attempt: label.optional(),
});
const walk = z.strictObject({
    from: node,
    to: node.optional(),
    direction: z.enum(['out', 'in', 'both']).default('both'),
    depth: integer(8, 1).default(3),
    limit: integer(256, 1).default(48),
    relation: label.optional(),
    asOf: z.iso.datetime().optional(),
    hypotheses: z.boolean().default(false),
    impact: z.boolean().default(false),
});
const time = (d) => d.observedAt ?? d.at;
const norm = (s) => s.normalize('NFKC').toLowerCase();
const body = (d) => norm([
    d.id,
    d.title,
    d.summary,
    d.details,
    d.source,
    d.topic,
    d.commit,
    d.version,
    ...d.tasks,
    ...d.files,
    ...d.evidence,
    ...d.artifacts,
].join(' '));
function accepts(p, d, f) {
    return ((!f.project || p.projectId === f.project) &&
        (!f.task || d.tasks.includes(f.task)) &&
        (!f.agent || [d.agent, d.author].includes(f.agent)) &&
        (!f.role || d.role === f.role) &&
        (!f.category || d.category === f.category) &&
        (!f.version || d.version === f.version) &&
        (!f.applies || !d.applies || d.applies === f.applies) &&
        (!f.source || d.source === f.source) &&
        (!f.since || Date.parse(time(d)) >= Date.parse(f.since)) &&
        (!f.status ||
            f.status === 'current' ||
            d.confidence === f.status ||
            (f.status === 'failure' && d.category === 'failure') ||
            f.status === 'conflict'));
}
function evidence(d, e) {
    return {
        ...e,
        source: d.id,
        revision: d.revision,
        author: d.author,
        at: time(d),
        method: 'structured',
        confidence: d.confidence,
    };
}
function historical(db, p, read) {
    const edges = [];
    for (const r of rows(db, 'SELECT id FROM knowledge_current')) {
        const d = read(r.id);
        if (d)
            for (const e of structure(p, d))
                edges.push(evidence(d, e));
    }
    return edges;
}
function machine(db, p, read) {
    const space = spaceFor(db, 'extract');
    if (!space)
        return [];
    const edges = [];
    for (const { id, hash, body } of rows(db, 'SELECT DISTINCT p.id,p.hash,p.body FROM memory_parts p JOIN memory_cache m USING(hash) WHERE space=?', space)) {
        const d = read(id);
        if (!d)
            continue;
        const parsed = z
            .array(inferred)
            .max(16)
            .safeParse(cached(db, space, hash));
        if (!parsed.success || digest(body) !== hash)
            continue;
        for (const x of parsed.data) {
            if (![x.from, x.to].every((s) => body.includes(s.slice(s.indexOf(':') + 1))))
                continue;
            try {
                safe(p, x);
            }
            catch {
                continue;
            }
            edges.push({ ...evidence(d, x), method: 'hypothesis', model: space, confidence: x.confidence });
        }
    }
    return edges;
}
// A breadth-first discovery tree omits cross edges. Find one directed
// witness per cyclic arc using only the bounded, authorized result graph.
// This covers intersecting cycles without enumerating all simple paths.
function directedCycles(edges) {
    const adjacency = new Map();
    for (const { from, to } of edges) {
        if (!adjacency.has(from))
            adjacency.set(from, new Set());
        adjacency.get(from).add(to);
    }
    const found = new Map();
    for (const [from, targets] of adjacency) {
        for (const to of targets) {
            const parent = new Map([[to, to]]);
            const queue = [to];
            for (const key of queue) {
                if (parent.has(from))
                    break;
                for (const next of adjacency.get(key) ?? []) {
                    if (parent.has(next))
                        continue;
                    parent.set(next, key);
                    queue.push(next);
                }
            }
            if (!parent.has(from))
                continue;
            const ring = [from];
            while (ring.at(-1) !== to)
                ring.push(parent.get(ring.at(-1)));
            ring.reverse();
            const start = ring.reduce((i, key, j) => (key < ring[i] ? j : i), 0);
            const canonical = [...ring.slice(start), ...ring.slice(0, start)];
            found.set(JSON.stringify(canonical), [...canonical, canonical[0]]);
        }
    }
    return [...found.values()];
}
function traverse(db, p, read, f, extra = []) {
    const old = f.asOf ? historical(db, p, read) : undefined;
    const additional = [...extra, ...(f.hypotheses && !old ? machine(db, p, read) : [])];
    const queue = [{ key: f.from, path: [] }];
    const seen = new Set([f.from]), edges = [];
    const emitted = new Set();
    let truncated = false;
    let path = f.from === f.to ? [] : null;
    for (let i = 0; i < queue.length; i++) {
        const { key, path: prefix } = queue[i];
        if (prefix.length >= f.depth)
            continue;
        const incoming = f.impact || f.direction !== 'out', outgoing = f.impact || f.direction !== 'in';
        const candidates = [];
        if (!old)
            for (const dir of [outgoing ? 'a' : '', incoming ? 'b' : ''].filter(Boolean)) {
                const batch = rows(db, 'SELECT id,a AS "from",rel AS relation,b AS "to" FROM memory_edges WHERE ' +
                    dir +
                    '=?' +
                    (f.relation ? ' AND rel=?' : '') +
                    ' ORDER BY id,a,rel,b LIMIT 513', key, ...(f.relation ? [f.relation] : []));
                if (batch.length > 512)
                    truncated = true;
                for (const e of batch.slice(0, 512)) {
                    const d = read(e.id);
                    if (d &&
                        structure(p, d).some((x) => x.from === e.from && x.relation === e.relation && x.to === e.to))
                        candidates.push(evidence(d, { from: e.from, to: e.to, relation: e.relation }));
                }
            }
        for (const e of [...candidates, ...(old ?? []), ...additional]) {
            if (f.relation && f.relation !== e.relation)
                continue;
            const next = outgoing && e.from === key && (!f.impact || (e.relation === 'applies_to' && e.to.startsWith('Task:')))
                ? e.to
                : incoming && e.to === key
                    ? e.from
                    : f.impact && e.from === key && e.relation === 'applies_to' && e.to.startsWith('Task:')
                        ? e.to
                        : null;
            if (!next)
                continue;
            if ([e.from, e.to].some((key) => {
                if (!key.startsWith('KnowledgeEntry:'))
                    return false;
                const id = key.slice('KnowledgeEntry:'.length);
                // Retired revisions remain valid supersession targets. A withdrawn
                // or inaccessible endpoint must not reappear via an incoming edge.
                const target = get(db, id);
                return target && !(e.relation === 'supersedes' && target.state === 'superseded') && !read(id);
            }))
                continue;
            const stamp = digest(e);
            if (emitted.has(stamp))
                continue;
            if (edges.length === f.limit) {
                truncated = true;
                break;
            }
            emitted.add(stamp);
            edges.push(e);
            if (!seen.has(next)) {
                seen.add(next);
                const chain = [...prefix, e];
                if (next === f.to)
                    path = chain;
                queue.push({ key: next, path: chain });
            }
        }
        if (edges.length === f.limit) {
            truncated = true;
            break;
        }
    }
    return {
        edges,
        path,
        cycles: directedCycles(edges),
        truncated,
        affected: f.impact ? [...seen].filter((x) => /^(Task|Test|Review):/.test(x)) : undefined,
    };
}
function directives(p, actor, f) {
    const at = f.asOf ? Date.parse(f.asOf) : Date.now();
    const key = f.context ?? f.task;
    return native(p, (s) => {
        const events = s.directives(!!f.asOf).filter((x) => Date.parse(x.at) <= at);
        const t = key ? s.getTask(key) : undefined;
        return applicable(editions(events, at).filter((x) => x.status === 'active'), actor, t ? [t] : [], { role: f.role }).flatMap((x) => {
            try {
                safe(p, x);
            }
            catch {
                return [];
            }
            return [
                {
                    id: x.id,
                    version: x.version,
                    effect: x.effect,
                    text: x.text,
                    at: x.at,
                    author: x.actor,
                    scope: x.scope,
                },
            ];
        });
    });
}
function orderEdges(orders, p) {
    return orders.flatMap((x) => {
        const s = x.scope;
        const targets = s.kind === 'project'
            ? ['Project:' + p.projectId]
            : s.kind === 'group'
                ? s.agents.map((id) => 'Agent:' + id)
                : [s.kind[0].toUpperCase() + s.kind.slice(1) + ':' + s.id];
        return targets.map((to) => ({
            from: 'Directive:' + x.id,
            to,
            relation: 'applies_to',
            source: 'directive:' + x.id,
            revision: x.version,
            author: x.author,
            at: x.at,
            method: 'journal',
            confidence: 'directive',
        }));
    });
}
// Stable bounded selection. An ineligible document never consumes a rank.
function shortlist(limit) {
    const best = [];
    return {
        qualifies(score) {
            return best.length < limit || score > best[best.length - 1].score;
        },
        add(id, score) {
            let lo = 0, hi = best.length;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (best[mid].score >= score)
                    lo = mid + 1;
                else
                    hi = mid;
            }
            if (lo === limit)
                return;
            best.splice(lo, 0, { id, score });
            if (best.length > limit)
                best.pop();
        },
        ids: () => best.map((x) => x.id),
    };
}
function* identifiers(rows) {
    for (const r of rows)
        yield String(r.id);
}
function vectors(db, q, read, { eligible, scope }) {
    const space = spaceFor(db, 'embed');
    if (!space)
        return [];
    const hash = digest(q.q);
    const raw = cacheRow(db, space, hash, true);
    let v = raw && readVector(raw, space, hash, undefined, true);
    if (raw && !v)
        return [];
    if (!v) {
        const passage = cacheRow(db, space, hash, false);
        if (passage)
            v = readVector(passage, space, hash);
    }
    if (!v && q.context) {
        const task = 'auto:task:' + digest(q.context);
        const fragment = read(task) &&
            row(db, 'SELECT hash,body FROM memory_parts WHERE id=? AND ord=0', task);
        if (fragment && digest(fragment.body) === fragment.hash) {
            const value = cacheRow(db, space, fragment.hash, false);
            if (value)
                v = readVector(value, space, fragment.hash);
        }
    }
    if (!v)
        return [];
    const best = shortlist(128);
    let id, score = 0;
    function finish() {
        if (!id || score <= 0 || !best.qualifies(score))
            return;
        const d = read(id);
        if (d && eligible(d))
            best.add(id, score);
    }
    // Scan in primary key order. Only the best fragment of the current
    // document and a bounded set of eligible winners have to stay in memory.
    const scan = db.prepare(`SELECT p.id,p.hash,p.body,c.result,c.seal
    FROM memory_parts p CROSS JOIN memory_cache c ON c.space=? AND c.hash=p.hash
    ${scope.sql ? 'WHERE ' + scope.exists('p.id') : ''}
    ORDER BY p.id,p.ord`);
    for (const x of scan.iterate(space, ...scope.args)) {
        if (x.id !== id) {
            finish();
            id = String(x.id);
            score = 0;
        }
        const hash = String(x.hash);
        const b = readVector(x, space, hash, v.length);
        if (!b || digest(x.body) !== hash)
            continue;
        let dot = 0;
        for (let i = 0; i < v.length; i++)
            dot += v[i] * b[i];
        if (dot > score)
            score = dot;
    }
    finish();
    return best.ids();
}
// Apply the same proof and scope checks to a crowded seed and file neighbors.
// Traversal still owns the discovery budget for intermediate nodes.
function neighbors(db, p, key, read, { eligible, scope }, limit, incomingOnly = false) {
    const hits = new Set();
    const adjacency = db.prepare('SELECT id,a,rel,b FROM memory_edges e WHERE ' +
        (incomingOnly ? 'b=?' : '(a=? OR b=?)') +
        (scope.sql ? ' AND ' + scope.exists('e.id') : '') +
        ' ORDER BY id,a,rel,b');
    for (const e of adjacency.iterate(...(incomingOnly ? [key] : [key, key]), ...scope.args)) {
        const id = String(e.id);
        if (hits.has(id))
            continue;
        const d = read(id);
        if (!d || !eligible(d))
            continue;
        const next = e.a === key ? String(e.b) : String(e.a);
        if (next.startsWith('KnowledgeEntry:') && !read(next.slice('KnowledgeEntry:'.length)))
            continue;
        if (!structure(p, d).some((link) => link.from === e.a && link.to === e.b && link.relation === e.rel))
            continue;
        hits.add(id);
        if (hits.size === limit)
            break;
    }
    return hits;
}
function retrieve(db, p, f, exclude) {
    const read = snapshot(db, p, f.asOf), words = terms(f.q).slice(0, 32);
    const list = new Map();
    const normalized = norm(f.q.trim());
    const precise = /^[a-f0-9]{7,64}$|^[^\s]*[.\d_:/-][^\s]*$/i.test(normalized);
    const conflicts = conflictLookup(db, read, f.asOf, f.applies);
    const eligible = (d) => accepts(p, d, f) &&
        (f.status !== 'conflict' || conflicts(d, true).length > 0) &&
        !(exclude &&
            ((['history', 'task'].includes(d.origin) && d.tasks.includes(exclude)) || d.category === 'history'));
    const capacity = precise ? 512 : Math.max(64, f.limit * 2);
    function rank(ids, method, weight = 1) {
        const seen = new Set();
        let i = 0;
        for (const id of ids) {
            if (seen.has(id))
                continue;
            const d = read(id);
            if (!d || !eligible(d))
                continue;
            seen.add(id);
            const x = list.get(id) ?? { doc: d, score: 0, why: [], exact: 0 };
            // A short shortlist needs rank separation. Text and Knowledge share a corpus.
            x.score += weight / (6 + ++i);
            x.why.push(method + ' #' + i);
            list.set(id, x);
            if (i === capacity)
                break;
        }
    }
    const hybrid = f.mode === 'hybrid';
    if (f.asOf) {
        check(hybrid || f.mode === 'fts', 'HISTORICAL_LEXICAL_ONLY');
        const candidates = shortlist(capacity);
        for (const id of identifiers(db.prepare('SELECT id FROM knowledge_current').iterate())) {
            const d = read(id);
            if (!d || !eligible(d))
                continue;
            const tokens = new Set(terms(body(d)));
            const matches = words.filter((w) => tokens.has(w) ||
                [...tokens].some((t) => (nominal(w) && nominal(w) === nominal(t)) || (/^[a-f0-9]{7,39}$/.test(w) && t.startsWith(w)))).length;
            if (!words.length || matches)
                candidates.add(id, matches);
        }
        rank(candidates.ids(), 'as-of');
    }
    else {
        const selection = { eligible, scope: searchScope(f) };
        const { scope } = selection;
        const filters = {
            q: f.q,
            task: f.task,
            category: f.category,
            version: f.version,
            applies: f.applies,
            limit: 50,
        };
        const text = hybrid || f.mode === 'knowledge'
            ? search(db, p, filters, exclude, true, true, selection).map((d) => d.id)
            : [];
        if (text.length)
            rank(text, 'knowledge', hybrid ? 0.55 : 1);
        if ((hybrid || f.mode === 'fts') && words.length) {
            const expr = words.map((w) => '"' + w + '"').join(' OR ');
            rank(identifiers(db
                .prepare(`SELECT c.id FROM knowledge_search JOIN knowledge_current c ON c.k=knowledge_search.rowid
          ${scope.sql ? 'JOIN knowledge_versions v ON v.id=c.id AND v.revision=c.revision' : ''}
          WHERE knowledge_search MATCH ? ${scope.sql ? 'AND ' + scope.sql : ''}
          ORDER BY bm25(knowledge_search,8,4,1,6),c.k`)
                .iterate(expr, ...scope.args)), 'fts', hybrid ? 0.55 : 1);
        }
        if (available(db)) {
            if (hybrid || f.mode === 'vector')
                rank(vectors(db, f, read, selection), 'vector', 1.6);
            if (hybrid || f.mode === 'graph') {
                const seeds = new Set();
                if (f.seed)
                    seeds.add(f.seed);
                if (f.context || f.task)
                    seeds.add('Task:' + (f.context ?? f.task));
                if (normalized) {
                    for (const r of rows(db, `SELECT a k FROM memory_edges WHERE a IN (?,?,?,?) UNION
      SELECT b k FROM memory_edges WHERE b IN (?,?,?,?) LIMIT 16`, ...[1, 2].flatMap(() => ['Task:', 'File:', 'Commit:', 'Version:'].map((x) => x + f.q))))
                        seeds.add(r.k);
                }
                const related = [];
                for (const seed of seeds) {
                    const result = traverse(db, p, read, walk.parse({ from: seed, depth: 2, limit: 64 }));
                    for (const e of result.edges)
                        related.push(e.source);
                    if (result.truncated) {
                        // Cover the seed and already reached first-hop vertices. Keep the
                        // original two-hop discovery budget even when a bridge is off-topic.
                        const keys = new Set([seed]);
                        for (const e of result.edges) {
                            if (e.from === seed)
                                keys.add(e.to);
                            if (e.to === seed)
                                keys.add(e.from);
                        }
                        const extra = new Set();
                        for (const key of keys) {
                            for (const id of neighbors(db, p, key, read, selection, 64))
                                if (extra.add(id).size === 64)
                                    break;
                            if (extra.size === 64)
                                break;
                        }
                        related.push(...extra);
                    }
                }
                if (hybrid && normalized) {
                    for (const key of text.slice(0, 4)) {
                        const d = read(key);
                        if (!d)
                            continue;
                        related.push(...d.related);
                        for (const file of d.files.slice(0, 2))
                            related.push(...neighbors(db, p, 'File:' + file, read, selection, 16, true));
                    }
                }
                rank(related, 'graph', 0.8);
            }
        }
        if (hybrid && (f.role || f.since || f.status || f.agent || f.source || f.project)) {
            // Apply selective predicates before a common word can crowd out the entire page.
            const candidates = db
                .prepare(`SELECT c.id FROM knowledge_current c JOIN knowledge_versions v ON v.id=c.id AND v.revision=c.revision
    WHERE (?='' OR instr(lower(v.doc),?)>0) ${scope.sql ? 'AND ' + scope.sql : ''} ORDER BY c.k DESC`)
                .iterate(normalized, normalized, ...scope.args);
            function* literal() {
                for (const id of identifiers(candidates)) {
                    const d = read(id);
                    if (d && body(d).includes(normalized))
                        yield id;
                }
            }
            rank(literal(), 'literal');
        }
    }
    for (const x of list.values()) {
        const d = x.doc;
        if (!hybrid)
            continue;
        const literal = normalized && body(d).includes(normalized);
        if (precise && literal) {
            const exact = [d.id, d.commit, d.source, ...d.tasks, ...d.files, ...d.evidence].some((s) => s && norm(s) === normalized) ||
                terms(body(d)).includes(normalized) ||
                (/^#?\d+$/.test(normalized) && d.source === 'event:' + normalized.replace('#', ''));
            x.exact = exact ? 2 : 1;
            x.why.push(exact ? 'identifier' : 'substring');
        }
        const local = !f.context || d.tasks.length === 0 || d.tasks.includes(f.context);
        if (!local)
            x.score *= 0.65;
        if (local && d.confidence === 'owner') {
            x.score += literal ? 0.12 : 0.035;
            x.why.push('owner');
        }
        if (local && d.confidence === 'confirmed') {
            x.score += 0.016;
            x.why.push('verified');
        }
        if (d.category === 'failure' && f.attempt && body(d).includes(norm(f.attempt))) {
            x.score += 0.025;
            x.why.push('previous failure');
        }
        if (f.applies && d.applies === f.applies) {
            x.score += 0.008;
            x.why.push('environment');
        }
        if (d.origin === 'history' && d.category === 'history')
            x.score *= 0.65;
        if (literal)
            x.score += 0.03;
        if (f.context && d.tasks.includes(f.context))
            x.why.push('task ' + f.context);
        x.score +=
            0.005 /
                (1 +
                    Math.max(0, (f.asOf ? Date.parse(f.asOf) : Math.floor(Date.now() / 86400000) * 86400000) - Date.parse(time(d))) /
                        86400000);
        if (d.confidence === 'hypothesis')
            x.score *= 0.8;
    }
    const sorted = [...list.values()].sort((a, b) => b.exact - a.exact || b.score - a.score || time(b.doc).localeCompare(time(a.doc)));
    const alternatives = sorted
        .filter((x) => x.doc.category === 'solution' && ['confirmed', 'owner'].includes(x.doc.confidence))
        .slice(0, 3);
    return sorted.slice(0, f.limit).map(({ doc: d, why }) => {
        const warning = d.category === 'failure'
            ? {
                advisory: true,
                reason: d.summary,
                by: d.agent ?? d.author,
                at: time(d),
                version: d.version,
                changedVersion: f.targetVersion && d.version ? f.targetVersion !== d.version : undefined,
                changes: sorted
                    .filter((x) => time(x.doc) > time(d) && x.doc.tasks.some((t) => d.tasks.includes(t)))
                    .slice(0, 3)
                    .map((x) => x.doc.id),
                alternatives: alternatives
                    .filter((x) => !d.tasks.length ||
                    x.doc.tasks.some((t) => d.tasks.includes(t)) ||
                    (d.topic && d.topic === x.doc.topic))
                    .map((x) => x.doc.id),
            }
            : undefined;
        return {
            id: d.id,
            revision: d.revision,
            category: d.category,
            title: d.title,
            summary: d.summary,
            at: time(d),
            source: d.source,
            author: d.agent ?? d.author,
            confidence: d.confidence,
            version: d.version,
            applies: d.applies,
            conflicts: conflicts(d),
            why,
            warning,
        };
    });
}
export function memoryHints(db, p, t, q, limit) {
    try {
        if (!available(db))
            return;
        const result = retrieve(db, p, query.parse({ q, limit, context: t.id, attempt: t.title.slice(0, 190) }), t.id);
        if (result.length)
            return result;
    }
    catch {
        /* The ordinary brief remains available without the optional projection. */
    }
}
export function lookupMemory(db, p, actor, input) {
    const f = query.parse(input);
    check(!f.project || f.project === p.projectId, 'PROJECT_MISMATCH');
    const orders = directives(p, actor, f);
    const items = retrieve(db, p, f);
    return {
        directives: orders,
        items: f.compact
            ? items.map((x) => ({
                id: x.id,
                summary: Array.from(x.summary).slice(0, 100).join(''),
                why: x.why,
                ...(x.warning && { warning: true }),
                ...(x.conflicts.length && { conflict: true }),
            }))
            : items,
    };
}
export async function memory(p, actor, action, input) {
    const write = ['build', 'embed', 'extract', 'encode', 'recall'].includes(action);
    if (write || action === 'estimate')
        admin(actor);
    native(p, (s) => s.events({ limit: 1 }));
    const db = database(p, write);
    try {
        if (action === 'build') {
            const f = z
                .strictObject({ reset: z.boolean().default(false), limit: integer(4096, 1).default(512) })
                .parse(input);
            const { upgrade } = await import('./indexer.mjs');
            const migration = upgrade(p, db, Math.min(128, f.limit));
            const page = build(db, p, f.reset, f.limit);
            return { ...page, refreshed: migration.refreshed, hasMore: migration.more || page.hasMore };
        }
        if (action === 'recall') {
            const f = query.parse(input);
            check(!f.asOf && !!f.q && (!f.project || f.project === p.projectId), 'INVALID_QUERY');
            let fallback;
            try {
                await (await import('./semantic.mjs')).semantic(db, p, 'encode', { q: f.q }, false);
            }
            catch (e) {
                fallback = reason(e);
            }
            db.exec('BEGIN');
            return { ...lookupMemory(db, p, actor, f), ...(fallback && { fallback }) };
        }
        if (['embed', 'extract', 'estimate', 'encode'].includes(action))
            return await (await import('./semantic.mjs')).semantic(db, p, action, input);
        db.exec('BEGIN');
        if (action === 'graph') {
            const f = walk.parse(input);
            check(available(db), 'BUILD_REQUIRED');
            const hints = directives(p, actor, {
                asOf: f.asOf,
                context: f.from.startsWith('Task:') ? f.from.slice(5) : undefined,
            });
            return traverse(db, p, snapshot(db, p, f.asOf), f, orderEdges(hints, p));
        }
        return lookupMemory(db, p, actor, input);
    }
    finally {
        db.close();
    }
}
