import { z } from 'zod';
import { openStore } from '../store.mjs';
import { taskStoreOptions } from '../profile-composition.mjs';
import { authorizeTaskOperation } from '../task-operations.mjs';
import { check, guard, id, reason, sha, taskKey } from './core.mjs';
import { coordinate, once } from './coordination.mjs';
import { group, guardCommit, observe, policy } from './cleanup-evidence.mjs';
const scanInput = z.strictObject({ request: id });
const selection = z.strictObject({ scan: id, group: group.optional(),
    tasks: z.array(taskKey).min(1).max(5000).optional(), yes: z.literal(true), request: id,
}).refine(v => !!v.group !== !!v.tasks);
const restore = z.strictObject({ batch: id, request: id });
const page = { start: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(100).default(8) };
const listInput = z.union([
    z.strictObject({ scan: id, group: group.optional(), ...page }),
    z.strictObject({ batch: id, ...page }),
]);
function read(db, key) {
    const found = db.prepare('SELECT value FROM meta WHERE key=?').get('shift.cleanup.' + key);
    return found ? JSON.parse(String(found.value)) : undefined;
}
function save(db, key, value) {
    db.prepare('INSERT INTO meta(key,value) VALUES (?,?)').run('shift.cleanup.' + key, JSON.stringify(value));
}
const itemKey = (batch, task) => 'item.' + sha(JSON.stringify([batch, task]));
function getScan(db, name) {
    const scan = read(db, 'scan.' + name);
    check(scan, 'SCAN_NOT_FOUND');
    return scan;
}
function getJob(db, name) {
    const job = read(db, 'job.' + name);
    check(job, 'BATCH_NOT_FOUND');
    return job;
}
function list(db, raw, tick) {
    const input = listInput.parse(raw);
    const { start, limit } = input;
    const range = (total) => {
        check(start < total || start === 0, 'OFFSET_OUTSIDE_RESULT');
        return { total, nextStart: start + limit < total ? start + limit : null };
    };
    if ('scan' in input) {
        const { rows, ...header } = getScan(db, input.scan);
        const selected = rows.filter(r => !input.group || r.group === input.group);
        return { ...header, scan: input.scan, ...range(selected.length), verify: 'task show ID and history --task ID',
            rows: selected.slice(start, start + limit).map(r => ({ task: r.task, revision: r.revision, group: r.group, evidence: r.evidence,
                links: r.links.map(l => ({ task: l.id, revision: l.revision, state: l.state })) })) };
    }
    const { batch } = input;
    const job = getJob(db, batch);
    return { batch, scan: job.scan, complete: !!read(db, 'done.' + batch),
        ...range(job.tasks.length), rows: job.tasks.slice(start, start + limit).map(task => {
            tick();
            return read(db, itemKey(batch, task)) ?? { task, state: 'pending' };
        }) };
}
function preview(scan, name, fits) {
    const counts = Object.fromEntries(group.options.map(g => [g, 0]));
    const examples = {};
    const head = { scan: name, inspected: scan.inspected, candidates: scan.rows.length, counts,
        idleDays: scan.idleDays, expiredDays: scan.expiredDays, more: 'cleanup list {scan,group} then task show ID' };
    for (const r of scan.rows) {
        counts[r.group]++;
        if (examples[r.group])
            continue;
        const example = { task: r.task, evidence: r.evidence, related: r.links[0]?.id };
        const test = { ...examples, [r.group]: example };
        if (fits({ ok: true, ...head, examples: test, request: name, replayed: false }))
            examples[r.group] = example;
    }
    const additional = [];
    const details = { ...head, examples, additional };
    for (const r of scan.rows) {
        if (examples[r.group]?.task === r.task)
            continue;
        additional.push({ group: r.group, task: r.task, evidence: r.evidence, related: r.links[0]?.id });
        if (!fits({ ok: true, ...details, request: name, replayed: false })) {
            additional.pop();
            break;
        }
    }
    return additional.length ? details : { ...head, examples };
}
function select(scan, input) {
    const selected = input.tasks ? new Set(input.tasks) : undefined;
    const rows = scan.rows.filter(r => selected ? selected.has(r.task) : r.group === input.group);
    check(!input.tasks || input.tasks.length === rows.length, 'INVALID_SELECTION');
    check(rows.length, 'EMPTY_SELECTION');
    return rows.map(r => r.task);
}
function start(db, data, tick) {
    if ('scan' in data) {
        const scan = getScan(db, data.scan);
        return { scan: data.scan, tasks: select(scan, data), undo: false };
    }
    const closed = getJob(db, data.batch);
    check(!closed.undo && read(db, 'done.' + data.batch), 'CLOSE_NOT_COMPLETE');
    const tasks = closed.tasks.filter(task => {
        tick();
        return read(db, itemKey(data.batch, task))?.state === 'closed';
    });
    check(tasks.length, 'NOTHING_TO_UNDO');
    return { scan: closed.scan, tasks, undo: true };
}
function prepare(db, now, actor, data, tick, config) {
    const batch = data.request;
    const reservation = once(db, now, actor, 'scan' in data ? 'cleanup.close' : 'cleanup.undo', data, () => {
        if ('scan' in data) {
            const scan = getScan(db, data.scan);
            check(scan.idleDays === config.idleDays && scan.expiredDays === config.expiredDays, 'THRESHOLDS_CHANGED');
        }
        save(db, 'job.' + batch, start(db, data, tick));
        return { batch };
    });
    const summary = read(db, 'done.' + batch);
    if (summary)
        return { summary, reservation };
    const job = getJob(db, batch);
    const scan = getScan(db, job.scan);
    const rows = new Map(scan.rows.map(r => [r.task, r]));
    const items = [];
    for (const task of job.tasks) {
        tick();
        if (read(db, itemKey(batch, task)))
            continue;
        const row = rows.get(task);
        const previous = 'batch' in data ? read(db, itemKey(data.batch, task)) : undefined;
        check(row && (!job.undo || previous?.state === 'closed'), 'INCOMPLETE_BATCH');
        items.push({ row, previous });
    }
    return { scan, items, reservation };
}
const stale = new Set(['REVISION_CONFLICT', 'STALE_ASSIGNMENT', 'TASK_NOT_FOUND', 'CHANGED', 'RENEWAL_CONFLICT']);
const refusals = new Set(['RELATED_CHANGED', 'NOT_AUTHORIZED', 'CLOCK_BEHIND', 'DIRECTIVE_STOP',
    'PENDING_REVIEW', 'PROTECTED', 'TASK_FINALIZED', 'NOT_REOPENABLE', 'REVISION_EXHAUSTED']);
function apply(p, actor, context, batch, scan, items) {
    // One handle, one execution budget, native atomicity per task. The hook runs
    // inside the same writer as the task event, before releasing file claims.
    let current;
    let before;
    const writer = openStore({
        ...taskStoreOptions(p), initialize: false, operationContext: context,
        rolePolicies: Object.fromEntries((p.roles ?? []).map(role => [role.id, role])),
        authorize: (arg) => {
            if (!current || arg.task.id !== current.row.task ||
                arg.action !== (current.previous ? 'reopen' : 'cancel'))
                return false;
            before = arg.task;
            return authorizeTaskOperation(p, arg);
        },
        sessionCommit: (task, ...args) => {
            const [db, at, tick] = args;
            check(current && before && current.row.task === task.id, 'INCOMPLETE_BATCH');
            const { row, previous } = current;
            const native = guardCommit(db, at, tick, actor, scan, row, before, previous?.native ?? row.native, !!previous);
            const key = itemKey(batch, task.id);
            check(!read(db, key), 'CHANGED');
            save(db, key, { task: task.id, state: previous ? 'reopened' : 'closed',
                revision: task.revision, generation: task.assignmentGeneration, native });
        },
    });
    try {
        for (const item of items) {
            current = item;
            before = undefined;
            const { row, previous } = item;
            const ctx = { actor, requestId: 'cleanup-' + sha(JSON.stringify([batch, row.task])),
                expectedRevision: previous?.revision ?? row.revision, assignmentId: previous ? null : row.assignment,
                assignmentGeneration: previous?.generation ?? row.generation };
            try {
                if (previous) {
                    const card = writer.getTask(row.task);
                    check(card.revision === previous.revision && card.state === 'cancelled', 'CHANGED');
                    writer.reopenTask(row.task, { reason: 'Undo cleanup ' + batch, nextAction: card.nextAction }, ctx);
                }
                else {
                    writer.cancelTask(row.task, { reason: 'Owner cleanup ' + batch + ' / ' + row.group + ' / ' + row.evidence }, ctx);
                }
            }
            catch (e) {
                const code = reason(e);
                if (!stale.has(code) && !refusals.has(code))
                    throw e;
                coordinate(p, true, context, db => {
                    const key = itemKey(batch, row.task);
                    if (!read(db, key))
                        save(db, key, { task: row.task, state: 'skipped', code: stale.has(code) ? 'CHANGED' : code });
                });
            }
        }
    }
    finally {
        writer.close();
    }
}
function finish(db, batch, tick) {
    const done = read(db, 'done.' + batch);
    if (done)
        return done;
    const summary = { changed: 0, skipped: 0 };
    for (const task of getJob(db, batch).tasks) {
        tick();
        const outcome = read(db, itemKey(batch, task));
        check(outcome, 'INCOMPLETE_BATCH');
        if (outcome.state === 'skipped') {
            summary.skipped++;
            summary.first ??= outcome;
        }
        else
            summary.changed++;
    }
    save(db, 'done.' + batch, summary);
    return summary;
}
export function cleanup(p, actor, action, raw, context, fits) {
    if (action === 'list')
        return coordinate(p, false, context, (db, _, tick) => list(db, raw, tick));
    const config = policy(p);
    if (action === 'scan') {
        const input = scanInput.parse(raw);
        const reply = coordinate(p, true, context, (db, at, tick) => once(db, at, actor, 'cleanup.scan', input, () => {
            const scan = observe(db, at, tick, actor, config);
            const result = preview(scan, input.request, fits);
            guard(result);
            save(db, 'scan.' + input.request, scan);
            return result;
        }));
        const full = { ok: true, ...reply };
        if (fits(full))
            return full;
        const { examples: _, additional: _more, ...short } = full;
        return short;
    }
    check(config.ownerSessionIds.some(uuid => uuid.toLowerCase() === actor.sessionUuid.toLowerCase()), 'OWNER_REQUIRED');
    const data = action === 'close' ? selection.parse(raw) : restore.parse(raw);
    const batch = data.request;
    const plan = coordinate(p, true, context, (db, at, tick) => prepare(db, at, actor, data, tick, config));
    try {
        if (plan.items) {
            if (plan.items.length)
                apply(p, actor, context, batch, plan.scan, plan.items);
        }
        const summary = plan.summary ?? coordinate(p, true, context, (db, _, tick) => finish(db, batch, tick));
        const reply = { ok: true, ...plan.reservation, batch, ...summary, more: 'cleanup list {batch}' };
        if (fits(reply))
            return reply;
        return { ...reply, first: summary.first && { code: summary.first.code } };
    }
    catch (e) {
        return { ok: false, batch, error: { code: reason(e) },
            next: 'Inspect cleanup list {batch}. Retry with the identical request to resume.' };
    }
}
