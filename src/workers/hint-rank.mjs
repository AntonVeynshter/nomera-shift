import { current, database, options, snapshot, terms, conflictLookup } from './knowledge.mjs';
import { nominal } from './inflection.mjs';
import { check, row } from './core.mjs';
// A stem is only evidence on a complete token. Avoid matching arbitrary prefixes.
const stop = new Set(('the and for with from then when after before this that into only task check test tests fix run ' +
    'update file issue error using work project und das der die mit den für von bei ein eine oder').split(' '));
const commonRussian = /^(?:\u043a\u0430\u043a|\u0434\u043b\u044f|\u0438\u043b\u0438|\u043f\u0440\u0438|\u0447\u0442\u043e|\u044d\u0442\u043e|\u0435\u0441\u043b\u0438|\u0431\u0435\u0437|\u043d\u0430\u0434|\u043f\u043e\u0434|\u043f\u043e\u0441\u043b\u0435|\u043f\u0440\u043e\u0432\u0435\u0440\u0438\u0442\u044c|\u043f\u0440\u043e\u0432\u0435\u0440\u043a\u0430|\u0438\u0441\u043f\u0440\u0430\u0432\u0438\u0442\u044c|\u0440\u0430\u0431\u043e\u0442\u0430)$/u;
function forms(token) {
    const values = [token];
    const ru = nominal(token);
    if (ru)
        values.push(ru.replaceAll('\u0451', '\u0435'));
    if (/^[a-zäöüß]+$/u.test(token)) {
        const de = token.replace(/(?:ern|eln|en|em|er|es|e|n|s)$/u, ending => ending === 'eln' || ending === 'ern' ? ending.slice(0, -1) : '');
        if (de.length >= 4)
            values.push(de);
        if (token.endsWith('n') && token.length > 5)
            values.push(token.slice(0, -1));
    }
    return values;
}
function words(text) {
    return terms(text).filter(w => (w.length >= 3 || /^f\d$/.test(w)) && !stop.has(w) && !commonRussian.test(w));
}
const pathKey = (s) => s.replaceAll('\\', '/').replace(/^\.\//, '');
const tagKey = (s) => s.replace(/^(?:#|Tag:)/i, '').toLowerCase();
function context(t) {
    const raw = [t.source, t.title, t.blocker, t.nextAction].filter(Boolean).join(' ');
    const tags = new Set([...raw.matchAll(/(?:^|\s)(?:#|tag:)([\p{L}\d_.-]+)/giu)].map(m => tagKey(m[1])));
    const files = new Set([pathKey(t.source ?? ''), ...[...raw.matchAll(/(?:^|[\s"'(])([^\s"'()]+[\\/][^\s"'(),;]+|[\w.-]+\.[\w]{1,10})/gu)]
            .map(m => pathKey(m[1]))].filter(Boolean));
    const parents = new Set([...raw.matchAll(/(?:^|\s)parent:([^\s,;]+)/giu)].map(m => m[1]));
    return { t, tags, files, parents, query: words([t.title, t.blocker, t.nextAction].join(' ')).slice(0, 32) };
}
function evidence(c, d) {
    const { t, parents, files, tags, query } = c;
    const nodes = (d.links ?? []).flatMap(l => [l.from, l.to]);
    const tasks = new Set([...d.tasks, ...nodes.filter(x => x.startsWith('Task:')).map(x => x.slice(5))]);
    if (d.origin === 'task' || d.category === 'history')
        return;
    if (tasks.has(t.id))
        return { weight: 100, why: 'task' };
    if ([...parents].some(x => tasks.has(x)))
        return { weight: 90, why: 'parent' };
    if (t.dependencies?.some(x => tasks.has(x)))
        return { weight: 85, why: 'dependency' };
    // A scoped policy must match its task family before considering secondary signals.
    // Source labels explain provenance. Only declared file links can establish a file match.
    if (tasks.size && (d.confidence === 'owner' || ['decision', 'constraint'].includes(d.category)))
        return;
    const paths = [...d.files, ...d.artifacts, ...nodes.filter(x => x.startsWith('File:')).map(x => x.slice(5))];
    if (paths.some(x => files.has(pathKey(x))))
        return { weight: 80, why: 'file' };
    if (t.resource && (d.taskFacts?.resource === t.resource || nodes.includes('Resource:' + t.resource)
        || d.related.includes('resource:' + t.resource)))
        return { weight: 75, why: 'resource' };
    const labels = [...d.related, d.topic ?? '', ...nodes.filter(x => x.startsWith('Tag:'))];
    if (labels.some(s => tags.has(tagKey(s))))
        return { weight: 70, why: 'tag' };
    const role = t.role && (d.role === t.role || nodes.includes('Role:' + t.role));
    if (role && !tasks.size && ['constraint', 'decision', 'procedure', 'solution', 'failure'].includes(d.category))
        return { weight: 60, why: 'role' };
    if (d.role && d.role !== t.role)
        return;
    if (!query.length)
        return;
    // Two weak coincidences in separate fields (for example a title and an
    // unrelated archive footer) must not manufacture a strong phrase.
    let matches = [];
    let code = false;
    for (const text of [d.title, d.summary, d.topic, d.details.slice(0, 1200)]) {
        if (!text)
            continue;
        const tokens = words(text);
        const stems = new Set(tokens.flatMap(forms));
        const local = query.filter(w => forms(w).some(s => stems.has(s)));
        if (local.length > matches.length)
            matches = local;
        if (local.some(w => /^(?:[a-z]+\d+|[a-f0-9]{7,40})$/.test(w) && tokens.includes(w))) {
            matches = local;
            code = true;
            break;
        }
    }
    if (!code && matches.length < 2 && !(role && matches.length))
        return;
    return { weight: Math.min(55, matches.length * 5 + (role ? 15 : 0) + (code ? 20 : 0)),
        why: (role ? 'role+' : '') + 'words:' + Array.from(matches.slice(0, 2).join('+')).slice(0, 48).join('') };
}
function hint(d, why, conflict) {
    return {
        id: d.id, revision: d.revision, source: d.source, why,
        confidence: d.confidence, summary: d.summary,
        ...(!['owner', 'confirmed'].includes(d.confidence) && { unverified: true }),
        ...(d.category === 'failure' && { warning: true }),
        ...(d.category === 'constraint' && { constraint: true }),
        ...(conflict && { conflict: true }),
    };
}
const authority = { owner: 0, confirmed: 1, observed: 2, hypothesis: 3 };
export function ranked(p, t) {
    const opt = options(p);
    if (!opt.briefTokens)
        return [];
    const c = context(t), db = database(p);
    try {
        db.exec('BEGIN');
        check(row(db, "SELECT 1 FROM sqlite_schema WHERE name='knowledge_current'"), 'ENTRY_NOT_FOUND');
        const read = snapshot(db, p), conflicts = conflictLookup(db, read);
        const shortlist = [];
        // The FTS index omits roles and typed links. Include structured rows even
        // with an empty query. Stream current editions, never historical bodies.
        const sql = 'SELECT v.doc' + current + "JOIN knowledge_search f ON f.rowid=c.k WHERE c.origin!='task' AND (c.origin!='history' OR json_extract(v.doc,'$.category')='handoff')";
        for (const record of db.prepare(sql).iterate()) {
            const d = JSON.parse(String(record.doc));
            const match = evidence(c, d);
            if (match)
                shortlist.push({ ...match, id: d.id, tier: authority[d.confidence], at: d.at });
        }
        shortlist.sort((a, b) => a.tier - b.tier || b.weight - a.weight ||
            b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
        const result = [];
        for (const match of shortlist) {
            // Only a valid current edition with live permissions can reach the caller.
            const d = read(match.id);
            if (!d)
                continue;
            result.push(hint(d, match.why, conflicts(d, true).length > 0));
            if (result.length >= opt.limit)
                break;
        }
        return result;
    }
    finally {
        db.close();
    }
}
