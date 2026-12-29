import { existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { z } from 'zod';
import { createExecutionContext, requireExecutionBudget } from '../execution-context.mjs';
import { leaseFacts } from '../roles.mjs';
import { check, digest, guard, reason, sha, taskKey } from './core.mjs';
import { coordinate } from './coordination.mjs';
import { bind, checkout, choose, permitted, projectPath, sameCheckout, selection } from './checkout.mjs';
import { fingerprint, visibility } from './evidence-path.mjs';
import { seat } from './file-state.mjs';
import { editions, heads, stopped } from './directive-view.mjs';
const key = (task) => 'shift.worktree.' + sha(task);
const query = z.strictObject({ task: taskKey, detail: z.boolean().default(false) });
const active = (card, actor, now) => card?.assignment &&
    card.assignment.holder.sessionUuid.toLowerCase() === actor.sessionUuid.toLowerCase() &&
    leaseFacts(card, now).state === 'live';
function worktree(p, ctx, location) {
    const { root, git, name } = checkout(p, ctx, location);
    const commit = git(['rev-parse', '--verify', 'HEAD^{commit}']).trim();
    check(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit), 'UNKNOWN_HEAD');
    const settings = git(['config', '--null', '--name-only', '--list']).split('\0');
    const disable = ['-c', 'core.hooksPath=', '-c', 'core.untrackedCache=false', '-c', 'core.fsmonitor=false'];
    for (const name of new Set(settings)) {
        if (!/^filter\./i.test(name))
            continue;
        check(/^filter\.[a-z0-9_.-]+\.(?:clean|process|smudge|required)$/i.test(name), 'UNKNOWN_FILTER');
        disable.push('-c', name + (/\.required$/i.test(name) ? '=false' : '='));
    }
    const args = [...disable, 'status', '--porcelain=v1', '-z', '--ignore-submodules=all', '--no-renames',
        '--untracked-files=all'];
    const raw = git(args);
    const visible = visibility(p, ctx, false);
    const changes = [];
    let partial = false;
    for (const line of raw.split('\0')) {
        if (!line)
            continue;
        requireExecutionBudget(ctx);
        const path = line.slice(3);
        const file = projectPath(name, path);
        if (!visible(file))
            continue;
        if (changes.length >= 2048) {
            partial = true;
            break;
        }
        const status = line.slice(0, 2);
        if (status.includes('D') && !existsSync(join(root, path))) {
            changes.push({ path, state: 'deleted' });
            continue;
        }
        const state = status === '??' || status.includes('A') ? 'new' : 'modified';
        try {
            changes.push({ path, state, ...fingerprint(p, file, ctx) });
        }
        catch {
            partial = true;
        }
    }
    check(git(['rev-parse', '--verify', 'HEAD^{commit}']).trim() === commit, 'HEAD_CHANGED');
    return { root, commit, changes, partial };
}
const failureKey = (task) => 'shift.observation.' + sha(task);
const failureCode = (error) => {
    const code = reason(error);
    if (code === 'ENOENT')
        return 'WORKTREE_MISSING';
    return /^(WORKTREE_|GIT_|INVALID_WORKTREE|LINKED_PATH|UNKNOWN_|HEAD_CHANGED)/.test(code)
        ? code : 'SNAPSHOT_FAILED';
};
// The writer validates the observed assignment and checkout again after out-of-transaction Git I/O.
export function capture(p, actor, task, receipt) {
    if (!task || !actor?.sessionUuid)
        return;
    const ctx = createExecutionContext({ deadlineMs: 3500 });
    const observed = coordinate(p, false, ctx, (db, now) => {
        const t = seat(db, task);
        if (!t?.assignment || !active(t, actor, now))
            return;
        const fence = { at: now, assignment: t.assignment.id, generation: t.assignmentGeneration,
            holder: actor.sessionUuid, revision: t.revision, renewal: t.assignment.renewalNumber };
        return { fence, choice: selection(db, t) };
    });
    if (!observed)
        return;
    const { fence, choice } = observed;
    let snapshot, location, failure;
    try {
        location = choose(p, ctx, choice);
        const data = worktree(p, ctx, location);
        guard(data);
        snapshot = { ...data, ...fence, digest: digest([data, fence.assignment, fence.revision, fence.renewal]) };
    }
    catch (error) {
        failure = failureCode(error);
        if (!receipt && !choice.saved && !choice.unconfirmed && !choice.paths.length && failure === 'WORKTREE_REQUIRED')
            return failure;
    }
    // An exhausted read budget must still allow a short failure marker to reach the next holder.
    const writer = failure ? createExecutionContext({ deadlineMs: 400 }) : ctx;
    return coordinate(p, true, writer, (db, now) => {
        const current = seat(db, task);
        if (!current?.assignment || !active(current, actor, now) || current.assignment.id !== fence.assignment ||
            current.assignmentGeneration !== fence.generation || current.revision !== fence.revision ||
            current.assignment.renewalNumber !== fence.renewal || now < fence.at ||
            digest(selection(db, current)) !== digest(choice))
            return 'SNAPSHOT_SUPERSEDED';
        const k = key(task), failed = failureKey(task);
        const select = db.prepare('SELECT value FROM meta WHERE key=?');
        const row = select.get(k), previous = row && JSON.parse(String(row.value));
        const error = select.get(failed);
        if ((previous && previous.at > fence.at) ||
            (error && JSON.parse(String(error.value)).at > fence.at))
            return 'SNAPSHOT_SUPERSEDED';
        const save = db.prepare('INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
        const status = failure ?? (snapshot?.partial ? 'SNAPSHOT_PARTIAL' : undefined);
        if (receipt && status)
            db.prepare('INSERT OR IGNORE INTO meta(key,value) VALUES (?,?)').run(receipt, status);
        if (!snapshot || !location) {
            save.run(failed, JSON.stringify({ ...fence, reason: failure }));
            return failure;
        }
        if (!choice.saved || choice.saved.path !== location)
            bind(db, current, location, false);
        if (error)
            db.prepare('DELETE FROM meta WHERE key=?').run(failed);
        if (previous?.digest !== snapshot.digest)
            save.run(k, JSON.stringify(snapshot));
        return status;
    });
}
// A retry presents the original observation warning without ever sampling a second checkout.
export function receiptObservation(p, actor, body, task, ctx) {
    try {
        const key = 'request' in body && typeof body.request === 'string'
            ? 'shift.observationReply.' + digest([actor.sessionUuid.toLowerCase(), body.request]) : undefined;
        const status = 'replayed' in body && body.replayed
            ? key && coordinate(p, false, ctx, db => db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value)
            : capture(p, actor, task, key);
        return typeof status === 'string' ? { ...body, worktreeStatus: status } : body;
    }
    catch {
        return { ...body, worktreeStatus: 'SNAPSHOT_FAILED' };
    }
}
function safe(p, s) {
    if (!s)
        return undefined;
    try {
        guard(s);
        const denied = p.sourceRead?.deniedPaths ?? [];
        const clean = (v) => v.replaceAll('\\', '/').toLowerCase();
        if (denied.some(name => clean(s).includes(clean(name))) ||
            /(?:^|[\s/\\])(?:\.env\b|\S*\.(?:key|pem)\b|(?:secret|credential)s?\.)/i.test(s))
            return 'withheld';
        return s;
    }
    catch {
        return 'withheld';
    }
}
export function recover(p, actor, raw, ctx, fits) {
    const { task, detail } = query.parse(raw);
    const visible = visibility(p, ctx, false);
    const view = coordinate(p, false, ctx, (db, now, tick) => {
        // The compact ownership index intentionally omits renewal text and evidence.
        const native = db.prepare('SELECT json FROM tasks WHERE id=?').get(task);
        check(native, 'TASK_NOT_FOUND');
        const card = JSON.parse(String(native.json));
        const lease = leaseFacts(card, now).state;
        check(lease !== 'live', 'HOLDER_LIVE');
        check(lease === 'expired' && card.assignment, 'NO_EXPIRED_ASSIGNMENT');
        const owner = card.assignment.holder;
        const orders = editions(heads(db, tick), now);
        const stop = !!stopped(orders, actor, card) || !!stopped(orders, owner, card);
        const row = db.prepare('SELECT value FROM meta WHERE key=?').get(key(task));
        const saved = row ? JSON.parse(String(row.value)) : undefined;
        const fault = db.prepare('SELECT value FROM meta WHERE key=?').get(failureKey(task));
        const error = fault && JSON.parse(String(fault.value));
        let snapshotReason = error && error.assignment === card.assignment.id && error.generation === card.assignmentGeneration
            ? error.reason : undefined;
        const { saved: pin, unconfirmed } = selection(db, card);
        if (unconfirmed)
            snapshotReason = 'WORKTREE_REQUIRED';
        let current = !unconfirmed && saved && saved.assignment === card.assignment.id && saved.generation === card.assignmentGeneration &&
            saved.holder.toLowerCase() === owner.sessionUuid.toLowerCase() ? saved : undefined;
        const folder = current ? relative(p.root, current.root).split(sep).join('/') || '.' : '.';
        if (current) {
            try {
                check(pin ? sameCheckout(p, folder, pin.path) : current.root === p.root, 'WORKTREE_CHANGED');
                permitted(p, ctx, folder);
            }
            catch {
                current = undefined;
                snapshotReason = 'WORKTREE_UNAVAILABLE';
            }
        }
        if (!current && !snapshotReason)
            snapshotReason = pin ? 'NO_OBSERVATION' : 'WORKTREE_REQUIRED';
        const files = current?.changes.filter(change => visible(projectPath(folder, change.path)));
        const blocked = !!card.blocker;
        return { task, lease, stopped: stop, blocked, blocker: safe(p, card.blocker),
            next: safe(p, card.nextAction) ?? 'Inspect the task brief.',
            done: safe(p, card.assignment.progress) ?? 'unknown', evidence: safe(p, card.assignment.evidence),
            operation: card.run ? { run: safe(p, card.run.runId), state: card.run.state ?? 'unknown' } : null,
            externalProcesses: 'unknown', worktree: current?.root, commit: current?.commit,
            observedAt: current ? new Date(current.at).toISOString() : undefined,
            snapshot: !current ? 'unknown' : snapshotReason ? 'stale' : current.partial ? 'partial' : 'recorded', snapshotReason,
            warning: 'Observation only. Check the original operation and restrictions before takeover.',
            files };
    });
    if (detail || fits({ ok: true, ...view }))
        return view;
    const head = { lease: view.lease, stopped: view.stopped, blocked: view.blocked,
        operation: view.operation, externalProcesses: view.externalProcesses, snapshot: view.snapshot,
        snapshotReason: view.snapshotReason, observedAt: view.observedAt, warning: view.warning, count: view.files?.length, more: 'session recover with detail true' };
    const short = (s, n) => s && Array.from(s).slice(0, n).join('');
    const small = { ...head, blocker: short(view.blocker, 80), next: short(view.next, 160), done: short(view.done, 80),
        worktree: view.worktree, commit: view.commit };
    if (fits({ ok: true, ...small })) {
        const files = [];
        for (const file of view.files ?? []) {
            if (!fits({ ok: true, ...small, files: [...files, file] }))
                break;
            files.push(file);
        }
        return files.length ? { ...small, files } : small;
    }
    return { ...head, operation: view.operation ? 'inspect original run' : null, blocker: short(view.blocker, 48),
        next: short(view.next, 80) };
}
