import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { readValidatedSourceFile } from '../source-read.mjs';
import { binding, checkout, choose, permitted, projectPath, sameCheckout, selection } from './checkout.mjs';
import { visibility } from './evidence-path.mjs';
import { check, guard, id, label, sha, taskKey } from './core.mjs';
import { coordinate, once, recalled } from './coordination.mjs';
import { overlap, relativePath } from './file-patterns.mjs';
import { readClaim, seat } from './file-state.mjs';
import { editions, heads, stopped } from './directive-view.mjs';
const paths = z.array(z.string().min(1).max(1024)).min(1).max(2048);
const common = { request: id, map: z.string().max(512).optional(),
    task: taskKey.optional(), worktree: z.string().min(1).max(1024).optional() };
const request = z.union([z.strictObject({ ...common, paths }),
    z.strictObject({ ...common, commit: z.string().regex(/^[a-f0-9]{7,64}$/i) })]);
const list = z.strictObject({ scan: id.optional(), task: taskKey.optional() }).refine(q => q.scan || q.task);
const rules = z.array(z.strictObject({ paths, tasks: z.array(taskKey).default([]),
    tags: z.array(label).default([]), checks: z.array(label).default([]) })).max(2048);
const reportKey = (scan) => 'shift.impact.' + scan;
const mark = (task) => 'shift.recheck.' + sha(task);
const normalize = (s) => s.trim().normalize('NFC').toLowerCase();
function inputs(p, data, context) {
    let commit;
    let files;
    check(!data.task || !data.worktree, 'AMBIGUOUS_WORKTREE');
    const task = data.task;
    const bound = task ? coordinate(p, false, context, db => {
        const card = seat(db, task);
        check(card, 'TASK_NOT_FOUND');
        return selection(db, card);
    }) : undefined;
    if (bound && !bound.saved && !bound.paths.length)
        check(false, 'WORKTREE_REQUIRED');
    const dir = data.worktree ?? (bound || 'commit' in data ? choose(p, context, bound) : '.');
    const worktree = permitted(p, context, dir);
    if ('commit' in data) {
        const { git } = checkout(p, context, worktree);
        commit = git(['rev-parse', '--verify', '--end-of-options', data.commit + '^{commit}'], 'UNKNOWN_COMMIT').trim();
        check(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit), 'UNKNOWN_COMMIT');
        // No rename coalescing. A move has a deletion and an addition.
        const delta = git(['diff-tree', '--root', '-r', '-m', '--no-commit-id', '--no-ext-diff', '--no-textconv',
            '--no-renames', '--ignore-submodules=none', '--name-only', '-z', commit, '--'], 'UNKNOWN_COMMIT');
        files = delta ? delta.split('\0').slice(0, -1) : [];
    }
    else
        files = data.paths;
    check(files.length <= 8192, 'SPLIT_CHANGE');
    const visible = visibility(p, context, false);
    let withheld = 0;
    const changed = [...new Set(files.flatMap(s => {
            check(!/[?*]/.test(s), 'EXPECTED_LITERAL_PATH');
            check(!/^(?:[a-z]:|[/\\])/i.test(s), 'INVALID_PATH');
            const full = projectPath(worktree, s);
            relativePath(p.root, full, false);
            if (!visible(full)) {
                withheld++;
                return [];
            }
            // Keep the project spelling for a later policy check, including on case-sensitive hosts.
            return [full.replaceAll('\\', '/')];
        }))];
    const source = data.map ? readValidatedSourceFile(p, { path: data.map }) : undefined;
    const mapping = source ? rules.parse(JSON.parse(source.bytes.toString('utf8'))) : [];
    guard({ changed, mapping });
    return { changed, commit, worktree, withheld, mapHash: source?.sha256, mapping };
}
// Use declarations and actual path tokens, never execute a criterion or project rule.
function describe(p, db, card) {
    const review = readClaim(db, card.id, true);
    const sets = [review, readClaim(db, card.id)];
    const files = new Map(), checks = new Set(), tags = new Set();
    // Resolve declarations from the card's generation, independently of how a change was supplied.
    // File sets, claim receipts and absolute project evidence already have project coordinates.
    const pin = binding(db, card).saved;
    const local = pin && pin.path !== '.' ? { root: pin.path, patterns: new Map() } : undefined;
    const add = (file, source, project = false) => {
        try {
            const path = relativePath(p.root, file);
            if (!local || project || isAbsolute(file))
                files.set(path, source);
            else {
                const prefix = relativePath(p.root, local.root, false) + '/';
                const full = path.startsWith(prefix) ? path : prefix + path;
                local.patterns.set(relativePath(p.root, full), source);
            }
        }
        catch { /* Unusable evidence stays unknown. */ }
    };
    for (const set of sets)
        for (const path of set?.paths ?? [])
            add(path, 'file set', true);
    const collect = (s) => {
        for (const line of s.split(/\r?\n/)) {
            const match = /^\s*(files?|paths?|checks?|tags?)\s*:\s*(.+)$/i.exec(line);
            if (match) {
                const name = match[1].toLowerCase();
                for (const token of match[2].split(',').map(x => x.trim()).filter(Boolean)) {
                    if (name.startsWith('tag'))
                        tags.add(normalize(token));
                    else if (name.startsWith('check'))
                        checks.add(token.slice(0, 200));
                    else
                        add(token, 'file declaration');
                }
                continue;
            }
            for (const token of line.matchAll(/(?:^|[\s"'(=])([^\s"'<>()|,;:]+\.[\p{L}\p{N}_-]{1,16})(?=$|[\s"',;:)])/gu))
                add(token[1], 'evidence');
            for (const token of line.matchAll(/(?:^|\s)#([\p{L}\p{N}_.-]+)/gu))
                tags.add(normalize(token[1]));
        }
    };
    const visit = (value) => {
        if (typeof value === 'string')
            collect(value);
        else if (value && typeof value === 'object')
            for (const [key, v] of Object.entries(value)) {
                if (['path', 'file', 'artifactPath'].includes(key) && typeof v === 'string')
                    add(v, 'evidence');
                else
                    visit(v);
            }
    };
    visit([card.source, card.title, card.acceptance, card.evidence, card.lastVerified, card.currentTechnicalReview?.artifact]);
    const eligible = card.state !== 'cancelled' && (!!review || ['completed', 'awaiting_author'].includes(card.state)
        || card.currentTechnicalReview?.decision === 'accepted');
    return { card, files, local, tags, checks, eligible };
}
function inspect(db, p, actor, at, tick, scan, { changed, commit, worktree, withheld, mapHash, mapping }) {
    const graph = new Map(), children = new Map();
    const unknownTasks = new Set(), matched = new Set();
    for (const row of db.prepare('SELECT json FROM tasks ORDER BY id').iterate()) {
        tick();
        const card = JSON.parse(String(row.json));
        const node = describe(p, db, card);
        graph.set(card.id, node);
        for (const dep of card.dependencies ?? []) {
            const group = children.get(dep) ?? [];
            group.push(node);
            children.set(dep, group);
        }
    }
    const claims = db.prepare("SELECT value FROM meta WHERE key >= 'shift.intent.' AND key < 'shift.intent/' AND json_extract(value,'$.op')='files.claim'");
    for (const row of claims.iterate()) {
        tick();
        const old = JSON.parse(String(row.value));
        const node = graph.get(old.input.task);
        if (!node || !old.result.claim || old.input.generation > node.card.assignmentGeneration)
            continue;
        for (const file of old.input.paths)
            node.files.set(relativePath(p.root, file), 'recorded claim');
    }
    const hints = new Map();
    const keys = changed.map(path => [path, relativePath(p.root, path, false)]);
    const hits = (pattern, root) => {
        const mask = relativePath(p.root, pattern);
        const depth = root?.split('/').length;
        const result = [];
        for (const [path, key] of keys) {
            tick();
            if (!overlap(mask, key))
                continue;
            // Glob keys fold case. Checkout identity must still use host filesystem semantics.
            if (root && !sameCheckout(p, root, path.split('/').slice(0, depth).join('/')))
                continue;
            result.push(path);
        }
        return result;
    };
    for (const node of graph.values()) {
        const inspectFiles = (patterns, root) => {
            for (const [pattern, why] of patterns)
                for (const path of hits(pattern, root)) {
                    matched.add(path);
                    node.reason ??= { kind: 'direct', why, path };
                }
        };
        inspectFiles(node.files);
        if (node.local)
            inspectFiles(node.local.patterns, node.local.root);
    }
    for (const rule of mapping) {
        tick();
        const paths = rule.paths.flatMap(pattern => hits(pattern));
        if (!paths.length)
            continue;
        const tagSet = rule.tags.map(normalize);
        for (const task of rule.tasks)
            if (!graph.has(task))
                unknownTasks.add(task);
        for (const node of graph.values()) {
            const direct = rule.tasks.includes(node.card.id);
            const tag = tagSet.find(t => node.tags.has(t));
            if (!direct && !tag)
                continue;
            for (const file of paths)
                matched.add(file);
            for (const check of rule.checks)
                node.checks.add(check);
            if (direct)
                node.reason ??= { kind: 'direct', why: 'project map', path: paths[0] };
            else
                hints.set(node, { kind: 'guess', why: 'tag ' + tag, path: paths[0] });
        }
    }
    function walk(queue) {
        for (const node of queue) {
            tick();
            for (const child of children.get(node.card.id) ?? []) {
                if (child.reason)
                    continue;
                const cause = node.reason;
                child.reason = { kind: cause.kind === 'guess' ? 'guess' : 'dependency', why: 'via ' + node.card.id, path: cause.path };
                queue.push(child);
            }
        }
    }
    walk([...graph.values()].filter(node => node.reason));
    for (const [node, why] of hints)
        node.reason ??= why;
    walk([...graph.values()].filter(node => node.reason?.kind === 'guess'));
    const orders = editions(heads(db, tick), at);
    const flags = [], unlinked = [];
    for (const node of graph.values()) {
        const { card, eligible, reason, checks } = node;
        if (!eligible)
            continue;
        if (!reason) {
            if (!node.files.size && !node.local?.patterns.size && !node.tags.size && !card.dependencies?.length)
                unlinked.push(card.id);
            continue;
        }
        const criterion = card.acceptance.criterion?.description;
        // Generic acceptance wording alone does not establish a shared check.
        if (!checks.size)
            checks.add(card.id + ': ' + (criterion?.slice(0, 150) || 'Review evidence'));
        flags.push({ task: card.id, revision: card.revision, ...reason, checks: [...checks],
            stopped: !!stopped(orders, actor, card) || !!stopped(orders, card.assignment?.holder, card), blocked: !!card.blocker });
    }
    return { scan, at, commit, mapHash, worktree: worktree === '.' ? undefined : worktree, withheld: withheld || undefined, flags, unlinked, unmapped: changed.filter(s => !matched.has(s)), unknownTasks: [...unknownTasks] };
}
function summary(report, tick) {
    const remaining = new Set(report.flags);
    const first = [];
    while (remaining.size && first.length < 3) {
        const groups = new Map();
        for (const row of remaining)
            for (const check of row.checks) {
                tick();
                const group = groups.get(check) ?? [];
                group.push(row);
                groups.set(check, group);
            }
        const [check, rows] = [...groups].sort((a, b) => b[1].length - a[1].length)[0];
        const { task, kind, why, path } = rows[0];
        first.push({ check, covers: rows.length, task, kind, why, path });
        for (const row of rows)
            remaining.delete(row);
    }
    const { flags, unlinked, unmapped, unknownTasks, scan, commit } = report;
    return { scan, commit, worktree: report.worktree, needsRecheck: flags.length, first, uncovered: remaining.size,
        unknown: { paths: unmapped.length + (report.withheld ?? 0), tasks: unlinked.length, missing: unknownTasks.length },
        stopped: flags.filter(r => r.stopped).length, blocked: flags.filter(r => r.blocked).length,
        next: 'Inspect files rechecks by scan. Respect stops and blockers. Unmatched coverage remains unknown.' };
}
// A saved result is immutable, but the current source grants may have narrowed.
function readReport(db, p, ctx, scan) {
    const row = db.prepare('SELECT value FROM meta WHERE key=?').get(reportKey(scan));
    check(row, 'SCAN_NOT_FOUND');
    const report = JSON.parse(String(row.value));
    if (report.worktree)
        permitted(p, ctx, report.worktree);
    const visible = visibility(p, ctx, false);
    check(report.flags.every(flag => visible(flag.path)) && report.unmapped.every(path => visible(path)), 'SOURCE_ACCESS_CHANGED');
    return report;
}
export function impact(p, actor, action, raw, ctx, fits) {
    if (action === 'rechecks') {
        const q = list.parse(raw);
        return coordinate(p, false, ctx, db => {
            const select = db.prepare('SELECT value FROM meta WHERE key=?');
            const hint = q.task && select.get(mark(q.task));
            const scan = q.scan ?? (hint ? JSON.parse(String(hint.value)).scan : undefined);
            if (!scan)
                return { task: q.task, status: 'unknown' };
            const report = readReport(db, p, ctx, scan);
            if (!q.task)
                return report;
            const flag = report.flags.find(f => f.task === q.task);
            return { scan, task: q.task, status: flag ? 'needs recheck' : 'unknown', flag };
        });
    }
    const q = request.parse(raw);
    const prior = coordinate(p, false, ctx, (db, now) => recalled(db, now, actor, 'files.impact', q));
    const write = () => {
        const source = inputs(p, q, ctx);
        return coordinate(p, true, ctx, (db, now, tick) => once(db, now, actor, 'files.impact', q, () => {
            const report = inspect(db, p, actor, now, tick, q.request, source);
            guard(report);
            const save = db.prepare('INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
            save.run(reportKey(q.request), JSON.stringify(report));
            for (const row of report.flags)
                save.run(mark(row.task), JSON.stringify({ scan: q.request,
                    revision: row.revision, kind: row.kind, why: row.why, path: row.path }));
            return summary(report, tick);
        }));
    };
    const out = { ok: true, ...(prior ?? write()) };
    if (out.replayed && typeof out.scan === 'string')
        coordinate(p, false, ctx, db => readReport(db, p, ctx, q.request));
    if (fits(out))
        return out;
    const { scan, stopped, blocked, next, unknown, needsRecheck, replayed, first } = out;
    const head = { ok: true, scan, stopped, blocked, next, unknown, needsRecheck, replayed };
    const rows = first;
    // Each greedy group counts only newly covered tasks. Count just the groups actually shown.
    for (let n = rows.length; n > 0; n--) {
        const shown = rows.slice(0, n);
        const uncovered = Number(needsRecheck) - shown.reduce((sum, r) => sum + r.covers, 0);
        const top = { ...head, first: shown, uncovered };
        if (fits(top))
            return top;
        const compact = { ...head, first: shown.map(({ check, covers }) => ({ check, covers })), uncovered };
        if (fits(compact))
            return compact;
    }
    const row = rows[0];
    const short = row ? [{ check: Array.from(row.check).slice(0, 60).join(''), covers: row.covers }] : [];
    return { ...head, first: short, uncovered: Number(needsRecheck) - (row?.covers ?? 0) };
}
