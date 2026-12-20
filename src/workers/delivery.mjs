import { atomic, check, digest, execute, native, reason, row, task, } from './core.mjs';
import { workerActor, checkpoint, verifyInputs } from './context.mjs';
import { database, entry, get, save, storeSolution } from './knowledge.mjs';
import { runById, set, setting } from './ledger.mjs';
import { publicData } from './policy.mjs';
import { verifyAuthor } from './events.mjs';
import { report } from './providers.mjs';
const fence = (r, t, op) => ({
    actor: workerActor(r),
    requestId: 'worker-' + op + '-' + r.id,
    expectedRevision: t.revision,
    assignmentId: t.assignment?.id ?? null,
    assignmentGeneration: t.assignmentGeneration,
});
function own(p, r, t) {
    const a = t.assignment;
    if (!a || a.holder.sessionUuid !== r.id || !(Date.parse(a.expiresAt) > Date.now()))
        return false;
    const held = receipt(p, r, 'claim')?.result;
    return !!held && held.assignmentId === a.id && held.assignmentGeneration === t.assignmentGeneration;
}
export function claim(p, r) {
    const t = task(p, r.task);
    if (own(p, r, t))
        return;
    check(t.revision === r.revision, 'STALE_TASK');
    check(!t.assignment && t.role === r.role && !t.run && t.state === 'open', 'TASK_UNAVAILABLE');
    native(p, (s) => s.claimTask(t.id, {}, fence(r, t, 'claim')), true);
}
function receipt(p, r, op) {
    const key = 'worker-' + op + '-' + r.id;
    const proof = native(p, (s) => s.getRequestEvidence(key));
    const event = proof.receipt?.result ?? proof.committed;
    return event &&
        event.requestId === key &&
        event.operation === op &&
        event.actorId === r.id &&
        event.projectId === p.projectId &&
        event.target.kind === 'task' &&
        event.target.id === r.task
        ? event
        : undefined;
}
function release(p, r) {
    const t = task(p, r.task);
    const held = own(p, r, t);
    if (!held)
        return false;
    const outcome = native(p, (s) => s.releaseTask(t.id, { reason: 'Worker step ended', nextAction: t.nextAction || 'Review advisory result ' + r.id }, fence(r, t, 'release'), { includeOutcome: true }), true);
    return !outcome.replayed;
}
// A cleanup failure must leave the obligation durable without stopping unrelated work.
export function cleanupClaim(db, p, r) {
    const key = 'claim:' + r.id;
    if (setting(db, key) === undefined && setting(db, 'claimsIndexed'))
        return false;
    let released = false;
    try {
        if (r.state !== 'done')
            released = release(p, r);
    }
    catch (e) {
        set(db, key, reason(e));
        return false;
    }
    // Native release commits first. A crash here leaves a harmless, retryable check.
    execute(db, 'DELETE FROM worker_state WHERE key=?', key);
    return released;
}
function remember(p, r, t, result, artifact) {
    const db = database(p, true);
    const author = workerActor(r).name;
    const details = 'Advisory interpretation, not verified: ' + result.summary;
    try {
        atomic(db, () => {
            if (artifact === 'solution' && result.verdict !== 'changes' && t.state === 'completed') {
                storeSolution(db, p, t.id, t.title, author, details);
                return;
            }
            const id = 'worker:' + digest([t.id, result.summary.trim().toLowerCase()]);
            if (!get(db, id))
                save(db, p, entry.parse({
                    id,
                    source: 'worker:' + r.id,
                    tasks: [t.id],
                    title: t.title.slice(0, 200),
                    category: 'research',
                    confidence: 'hypothesis',
                    summary: result.summary,
                    details,
                    evidence: result.sources,
                }), author, 'worker');
        });
    }
    finally {
        db.close();
    }
}
function createFix(db, p, r, b, report) {
    if (r.trigger === 'recheck' || r.checkTask || !report.findings.length)
        return;
    const key = 'issue-' +
        digest([
            r.task,
            report.findings.map((x) => [x.affectedFiles, x.affectedLines, x.description]).sort(),
        ]).slice(0, 36);
    const source = 'worker-review:' + r.task;
    const ticket = {
        id: key,
        source,
        role: b.fixRole,
        title: 'Review finding: ' + report.findings[0].description.slice(0, 160),
        acceptance: 'Resolve and independently verify the findings from ' + r.id,
        nextAction: b.tools.includes('propose')
            ? report.findings
                .map((x) => x.recommendedFix)
                .join('\n')
                .slice(0, 9500)
            : 'Investigate the review evidence and verify the outcome independently.',
    };
    native(p, (s) => {
        const existing = s.getRoleContext([]).tasks.find((x) => x.id === key);
        if (existing)
            check(s.getTask(key).source === source, 'FIX_ID_CONFLICT');
        else
            s.createTask(ticket, { actor: workerActor(r), requestId: 'worker-create-' + r.id });
    }, true);
    execute(db, 'UPDATE worker_runs SET fix=? WHERE id=?', key, r.id);
}
export function deliver(db, p, c, b, r) {
    check(r.result, 'RESULT_REQUIRED');
    const result = report.parse(JSON.parse(r.result));
    publicData(c, result);
    const t = task(p, r.task);
    if (b.execution === 'claim' && !own(p, r, t)) {
        check(finishReleased(db, p, r), 'LOST_ASSIGNMENT');
        return;
    }
    verifyInputs(p, r, b);
    const marker = '[AI advisory ' + r.id + ']';
    const published = t.comments?.some((x) => x.text.startsWith(marker));
    if (b.cross && r.checkTask)
        verifyAuthor(db, p, c, r, t);
    if (t.revision !== r.revision) {
        const changes = native(p, (s) => s.events({ taskId: t.id, beforeSeq: null, limit: 64 })).items.filter((e) => e.afterRevision > r.revision);
        check(changes.length === t.revision - r.revision &&
            changes.every((e) => e.action === 'comment' && !!row(db, 'SELECT 1 FROM worker_runs WHERE id=?', e.actor.sessionUuid)), 'STALE_TASK');
    }
    const live = () => {
        const current = runById(db, r.id);
        check(current.writer === r.writer &&
            current.state === 'applying' &&
            !current.cancelled &&
            current.until > Date.now(), 'RUN_NOT_ACTIVE');
    };
    live();
    if (b.tools.includes('publish') && !published) {
        const note = [
            marker,
            result.verdict,
            result.summary,
            ...result.sources,
            ...(b.tools.includes('propose')
                ? result.findings.map((f) => f.description + ' / ' + f.recommendedFix)
                : []),
        ]
            .join('\n')
            .slice(0, 9800);
        native(p, (s) => s.commentTask(t.id, { kind: 'note', text: note }, fence(r, t, 'publish')), true);
    }
    live();
    if (b.tools.includes('create') && result.verdict === 'changes') {
        if (b.tools.includes('publish'))
            verifyInputs(p, r, b);
        createFix(db, p, r, b, result);
    }
    live();
    if (b.tools.includes('remember'))
        remember(p, r, t, result, b.artifact);
    if (b.execution === 'claim') {
        live();
        execute(db, 'UPDATE worker_runs SET context=? WHERE id=? AND writer=?', JSON.stringify({ ...checkpoint(r), effects: true }), r.id, r.writer);
        release(p, r);
        check(receipt(p, r, 'release'), 'LOST_ASSIGNMENT');
    }
    complete(db, r);
}
// Verify delivery without replaying tools or consulting a replacement binding.
export function finishReleased(db, p, r) {
    if (!r.result || !checkpoint(r).effects || !receipt(p, r, 'release'))
        return false;
    complete(db, r);
    return true;
}
function complete(db, r) {
    execute(db, "UPDATE worker_runs SET state='done',error=NULL,context=?,until=0 WHERE id=? AND writer IS ? AND state IN ('applying','ready')", JSON.stringify({ inputs: checkpoint(r).inputs }), r.id, r.writer);
}
