import { readdirSync } from 'node:fs';
import { z } from 'zod';
import { requireExecutionBudget } from '../execution-context.mjs';
import { check, guard, id } from './core.mjs';
import { coordinate, once, recalled } from './coordination.mjs';
import { checkedPath, fingerprint, visibility } from './evidence-path.mjs';
import { relativePath, overlap } from './file-patterns.mjs';
import { issues, sources } from './source-list.mjs';
const file = z.string().min(1).max(1024);
const scan = z.strictObject({ request: id, root: file, lists: z.array(file).min(1).max(32), baseline: id.optional() });
const filter = z.strictObject({ scan: id, start: z.number().int().nonnegative().default(0),
    limit: z.number().int().min(1).max(100).default(8), issue: z.string().optional(), all: z.boolean().default(false) });
const credit = z.strictObject({ scan: id });
const key = (s) => 'shift.assets.' + s;
const named = (s) => s || 'not stated';
const status = 'owner decision required';
function read(db, query, visible) {
    const row = db.prepare('SELECT value FROM meta WHERE key=?').get(key(query));
    check(row, 'NO_SOURCE_SCAN');
    const saved = JSON.parse(String(row.value));
    check(visible(saved.root, true) && saved.lists.every(file => visible(file)) &&
        saved.files.every(item => visible(item.path)), 'SOURCE_ACCESS_CHANGED');
    return saved;
}
function inventory(p, ctx, q, visible, prior) {
    check(visible(q.root, true) && q.lists.every(name => visible(name)), 'SOURCE_ACCESS_REQUIRED');
    check(!prior || prior.root === q.root, 'BASELINE_ROOT_CHANGED');
    const records = q.lists.flatMap(file => sources(p, file));
    const previous = new Map(prior?.files.filter(item => item.present).map(item => [item.path, item]));
    const files = [], credits = new Map(), seen = new Set();
    const used = new Set(), counts = {};
    const add = (path, issues, comparison, meta, present = true) => {
        check(files.length < 25000, 'SPLIT_INVENTORY');
        for (const issue of issues)
            counts[issue] = (counts[issue] ?? 0) + 1;
        files.push({ path, present, ...meta, issues, comparison, status: issues.length ? status : 'stated' });
        seen.add(path);
    };
    let skipped = 0, visits = 0;
    function walk(dir) {
        requireExecutionBudget(ctx);
        const target = checkedPath(p, dir);
        const entries = readdirSync(target, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
        for (const entry of entries) {
            requireExecutionBudget(ctx);
            check(++visits <= 50000, 'SPLIT_INVENTORY');
            const path = dir + '/' + entry.name;
            if (entry.isSymbolicLink() || !visible(path, entry.isDirectory())) {
                skipped++;
                continue;
            }
            if (entry.isDirectory()) {
                walk(path);
                continue;
            }
            if (!entry.isFile()) {
                skipped++;
                continue;
            }
            if (q.lists.includes(path))
                continue;
            const name = relativePath(p.root, path, false);
            const matches = records.filter(r => r.paths.some(pattern => overlap(pattern, name)));
            for (const row of matches)
                used.add(row);
            const record = matches.length === 1 ? matches[0] : undefined;
            const findings = record ? issues(record) : matches.length ? ['ambiguous sources'] :
                ['source not stated', 'author not stated', 'link not stated', 'license not stated', 'sale unclear'];
            const baseline = previous.get(path)?.sha256;
            const declared = record?.sha256 || record?.hashes.get(name);
            let meta;
            try {
                meta = fingerprint(p, path, ctx);
            }
            catch {
                requireExecutionBudget(ctx);
                findings.push('file unavailable');
            }
            const differs = !!meta && !!((baseline && baseline !== meta.sha256) || (declared && declared !== meta.sha256));
            if (differs)
                findings.push('file changed');
            if (prior && !previous.has(path))
                findings.push('new since baseline');
            const comparison = !meta || !(baseline || declared) ? 'unknown' : differs ? 'changed' : 'matches';
            add(path, findings, comparison, meta);
            if (!record)
                credits.set(path, true);
            else {
                const { author, title, license, url, labels: paths } = record;
                const titleText = title || paths.slice(0, 2).join(', ') + (paths.length > 2 ? ' ...' : '');
                const line = [titleText, named(author), named(license), named(url)].join(' | ');
                credits.set(line, !!findings.length || !!credits.get(line));
            }
        }
        check(checkedPath(p, dir) === target, 'DIRECTORY_CHANGED');
        const after = readdirSync(target).sort();
        check(after.length === entries.length && entries.every((item, i) => item.name === after[i]), 'DIRECTORY_CHANGED');
    }
    walk(q.root);
    const observed = seen.size;
    for (const name of previous.keys())
        if (!seen.has(name))
            add(name, ['missing since baseline'], 'unknown', undefined, false);
    const names = new Set(files.map(item => relativePath(p.root, item.path, false)));
    for (const row of records)
        for (const [index, path] of row.paths.entries()) {
            const label = row.labels[index];
            if (/[?*]/.test(path) || !path.startsWith(relativePath(p.root, q.root) + '/') || !visible(label))
                continue;
            if (!names.has(path)) {
                names.add(path);
                add(label, ['listed file missing'], 'unknown', undefined, false);
            }
        }
    const report = { root: q.root, lists: q.lists, files, skipped, credits: [...credits].map(([line, warn]) => warn ? line + ' | ' + status : line).sort() };
    guard(report);
    const affected = files.filter(item => item.issues.length);
    const summary = { scan: q.request, observed, records: records.length, unmatched: records.length - used.size,
        decision: affected.length, counts, skipped, unknownComparison: files.filter(item => item.comparison === 'unknown').length,
        next: 'Inspect files findings and files credits by scan. Confirm terms and incomplete coverage with the owner.' };
    return { report, summary, example: affected[0] };
}
export function assets(p, actor, action, raw, ctx) {
    const visible = visibility(p, ctx, true);
    if (action !== 'sources') {
        if (action === 'credits') {
            const q = credit.parse(raw);
            const report = coordinate(p, false, ctx, db => read(db, q.scan, visible));
            return { text: report.credits.join('\n'), skipped: report.skipped };
        }
        const q = filter.parse(raw);
        const report = coordinate(p, false, ctx, db => read(db, q.scan, visible));
        const all = report.files.filter(r => q.issue ? r.issues.includes(q.issue) : q.all || r.issues.length);
        const rows = all.slice(q.start, q.start + q.limit);
        return { scan: q.scan, total: all.length, rows, nextStart: q.start + rows.length < all.length ? q.start + rows.length : null };
    }
    const q = scan.parse(raw);
    const op = 'files.sources';
    const original = coordinate(p, false, ctx, (db, now) => {
        const prior = recalled(db, now, actor, op, q);
        if (prior)
            read(db, q.request, visible);
        return prior;
    });
    if (original)
        return { ok: true, ...original };
    const prior = q.baseline ? coordinate(p, false, ctx, db => read(db, q.baseline, visible)) : undefined;
    const { report, summary, example } = inventory(p, ctx, q, visible, prior);
    const result = coordinate(p, true, ctx, (db, now) => once(db, now, actor, op, q, () => {
        db.prepare('INSERT INTO meta(key,value) VALUES (?,?)').run(key(q.request), JSON.stringify(report));
        const sample = { ...summary, example };
        return Buffer.byteLength(JSON.stringify(sample)) <= 1100 ? sample : summary;
    }));
    return { ok: true, ...result };
}
