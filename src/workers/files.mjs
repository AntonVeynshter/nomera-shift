import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { authorizeTaskOperation } from '../task-operations.mjs';
import { assignmentExpiryMs, leaseFacts } from '../roles.mjs';
import { check, digest, integer, taskKey } from './core.mjs';
import { coordinate, once, stringKey } from './coordination.mjs';
import { receiptObservation } from './recovery.mjs';
import { claims, dropClaim, fileClock, readClaim, saveClaim, seat } from './file-state.mjs';
import { editions, heads, stopped } from './directive-view.mjs';
import { branchName, compare } from './branch-compare.mjs';
import { relativePath, overlap } from './file-patterns.mjs';
const paths = z.array(z.string().min(1).max(1024)).min(1).max(128);
const shape = { branch: stringKey.transform(branchName), paths };
const preview = z.strictObject(shape);
const fence = { request: stringKey, task: taskKey, revision: integer(Number.MAX_SAFE_INTEGER, 1),
    assignment: stringKey, generation: integer(Number.MAX_SAFE_INTEGER) };
const create = z.strictObject({ ...fence, ...shape, renewal: integer(Number.MAX_SAFE_INTEGER).optional() });
const allow = create.extend({ reason: stringKey, conflict: z.string().regex(/^[a-f0-9]{64}$/) });
const release = z.strictObject({ ...fence, claim: z.uuid() });
const submit = release.extend({ version: stringKey });
const listing = z.strictObject({ task: taskKey.optional() });
const branches = z.strictObject({ left: shape.branch, right: shape.branch });
const rules = z.strictObject({ nonMergeable: paths.optional() });
export function masks(p) {
    return (rules.parse(p.fileClaims ?? {}).nonMergeable ?? []).map(path => relativePath(p.root, path));
}
function summary(record) {
    const { kind, task, branch, since, holder, version, exception, claim } = record;
    return { kind, task, branch, since, holder, version, exception, claim };
}
export function intersections(active, files, policy, skip, tick) {
    const result = [];
    const submitted = new Set(active.filter(c => c.kind === 'review').map(c => c.claim));
    for (const record of active) {
        if (record.kind === 'orphan' || (record.kind !== 'review' && (record.claim === skip || submitted.has(record.claim))))
            continue;
        for (const path of files)
            for (const held of record.paths) {
                tick();
                if (!overlap(path, held))
                    continue;
                const exclusive = policy.find(mask => overlap(path, held, mask));
                result.push({ ...summary(record), path, held, exclusive });
                check(result.length <= 4096, 'TOO_MANY_INTERSECTIONS');
            }
    }
    return result.sort((a, b) => Number(!!b.exclusive) - Number(!!a.exclusive));
}
function inspectBranches(p, data, context) {
    const { left, right } = branches.parse(data);
    check(left !== right, 'SAME_BRANCH');
    const diff = compare(p.root, left, right, context);
    const policy = masks(p);
    return coordinate(p, false, context, (db, at, tick) => {
        const entries = claims(db, at, tick);
        const shared = [];
        const review = [];
        for (const side of [diff.left, diff.right]) {
            const protectedSets = entries.filter(c => c.kind === 'review' && c.branch !== side.branch);
            for (const [path, edits] of side.edits) {
                tick();
                if (side === diff.left && diff.right.edits.has(path))
                    shared.push({ path, left: edits,
                        right: diff.right.edits.get(path), exclusive: policy.find(mask => overlap(path, mask)) });
                for (const record of protectedSets) {
                    if (record.paths.some(pattern => overlap(path, pattern)))
                        review.push({ path, changedIn: side.branch, ...summary(record) });
                }
            }
        }
        return { base: diff.base, left: diff.left.commit, right: diff.right.commit, shared, review };
    });
}
function compact(value, fits) {
    if (fits(value))
        return value;
    const { ok, error, claim, request, task, conflict, count, first, replayed, submitted, released, worktreeStatus } = value;
    const head = { ok, error, claim, request, task, conflict, count, replayed, submitted, released, worktreeStatus, more: 'files list' };
    if (first && typeof first === 'object' && 'holder' in first) {
        const { holder, kind, branch, since, task: other } = first;
        const short = { ...head, first: { holder, kind, task: other, branch, since } };
        if (fits(short))
            return short;
        const id = { ...head, first: { holder: holder.sessionUuid, kind } };
        if (fits(id))
            return id;
        return { ok, error, claim, count, replayed, conflict, worktreeStatus, holder: holder.sessionUuid, more: 'files list' };
    }
    return head;
}
export function filesAction(p, actor, action, data, context, fits, origin = 'local') {
    if (action === 'compare')
        return inspectBranches(p, data, context);
    if (action === 'list') {
        const query = listing.parse(data);
        return coordinate(p, false, context, (db, now, tick) => {
            const all = claims(db, now, tick).filter(c => !query.task || c.task === query.task)
                .map(({ localPaths: _local, ...claim }) => claim);
            return { claims: all.filter(c => c.kind !== 'orphan'), orphans: all.filter(c => c.kind === 'orphan') };
        });
    }
    const policy = masks(p);
    const normalize = (raw) => [...new Set(raw.map(path => relativePath(p.root, path)))].sort();
    if (action === 'check') {
        const input = preview.parse(data);
        return coordinate(p, false, context, (db, now, tick) => ({ branch: input.branch,
            conflicts: intersections(claims(db, now, tick), normalize(input.paths), policy, undefined, tick) }));
    }
    const input = action === 'claim' ? { ...create.parse(data), op: 'claim' } :
        action === 'allow' ? { ...allow.parse(data), op: 'allow' } :
            action === 'submit' ? { ...submit.parse(data), op: 'submit' } : { ...release.parse(data), op: 'release' };
    const result = coordinate(p, true, context, (db, now, tick, until) => once(db, now, actor, 'files.' + action, input, () => {
        check(now >= fileClock(db), 'CLOCK_BEHIND');
        db.prepare("INSERT INTO meta(key,value) VALUES ('shift.filesClock',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
            .run(String(now));
        const task = seat(db, input.task);
        check(task, 'TASK_NOT_FOUND');
        check(task.revision === input.revision, 'REVISION_CONFLICT');
        const assignment = task.assignment;
        check(assignment?.id === input.assignment && task.assignmentGeneration === input.generation &&
            assignment.generation === input.generation, 'STALE_ASSIGNMENT');
        if (input.op === 'claim' && input.renewal !== undefined)
            check(assignment.renewalNumber === input.renewal, 'RENEWAL_CONFLICT');
        const granting = input.op === 'allow';
        const holder = assignment.holder;
        check(granting ? authorizeTaskOperation(p, { action: 'reassign', actor, task }) :
            actor.sessionUuid.toLowerCase() === holder.sessionUuid.toLowerCase(), 'NOT_AUTHORIZED');
        check(!['cancelled', 'completed', 'awaiting_author'].includes(task.state), 'TASK_FINALIZED');
        check(leaseFacts(task, now).state === 'live', 'ASSIGNMENT_EXPIRED');
        until(assignmentExpiryMs(assignment));
        const stored = readClaim(db, task.id);
        const record = stored?.assignment === assignment.id && stored.generation === input.generation ? stored : undefined;
        if (input.op === 'release') {
            check(record?.claim === input.claim, 'STALE_CLAIM');
            dropClaim(db, task.id);
            return { task: task.id, released: true };
        }
        check(!stopped(editions(heads(db, tick), now), holder, task), 'DIRECTIVE_STOP');
        check(!readClaim(db, task.id, true), 'REVIEW_PENDING');
        if (input.op === 'submit') {
            check(record?.claim === input.claim, 'STALE_CLAIM');
            saveClaim(db, { ...record, kind: 'review', version: input.version, since: new Date(now).toISOString() });
            return { task: task.id, claim: record.claim, submitted: true };
        }
        check(!record || record.branch === input.branch, 'RELEASE_CLAIM_FIRST');
        const files = normalize([...(record?.paths ?? []), ...input.paths]);
        check(files.length <= 128, 'TOO_MANY_PATHS');
        const all = claims(db, now, tick);
        const conflicts = intersections(all, files, policy, record?.claim, tick);
        const blocked = conflicts.filter(c => c.exclusive);
        const conflict = blocked.length ? digest([task.id, input.assignment, input.generation, input.branch, files, blocked]) : undefined;
        const details = { task: task.id, count: conflicts.length, first: conflicts[0], conflict,
            ...(conflicts.length > 1 && { more: 'files check' }), orphans: all.filter(c => c.kind === 'orphan').length };
        if (granting)
            check(conflict === input.conflict, 'STALE_CONFLICT');
        else if (conflict && conflict !== record?.exception?.conflict)
            return { ok: false, error: { code: 'FILE_BUSY' }, ...details };
        // The conflict set is shared. Only declarations made locally can select a host checkout.
        const previous = record?.localPaths ?? [];
        const localPaths = origin === 'link' ? previous : normalize([...previous, ...input.paths]);
        const claim = {
            localPaths,
            task: task.id, kind: 'active', holder, claim: randomUUID(), branch: input.branch, paths: files,
            assignment: input.assignment, generation: input.generation, since: record?.since ?? new Date(now).toISOString(),
            exception: granting ? { by: actor, reason: input.reason, conflict: input.conflict } : conflict ? record?.exception : undefined,
        };
        saveClaim(db, claim);
        return { ...details, claim: claim.claim, ...(claim.exception && { exception: claim.exception }) };
    }));
    const reply = { ok: true, ...result };
    const observe = (action === 'claim' || action === 'submit') && reply.ok && 'task' in reply;
    return compact(observe ? receiptObservation(p, actor, reply, input.task, context) : reply, fits);
}
