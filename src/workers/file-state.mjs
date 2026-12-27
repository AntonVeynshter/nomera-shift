import { leaseFacts } from '../roles.mjs';
import { fail } from '../errors.mjs';
const key = (task, review = false) => (review ? 'shift.submitted.' : 'shift.file.') + task;
export function seat(db, id) {
    const row = db.prepare('SELECT metadata_json FROM task_meta WHERE task_id=?').get(id);
    if (row)
        return JSON.parse(String(row.metadata_json));
}
export function readClaim(db, task, review = false) {
    const row = db.prepare('SELECT value FROM meta WHERE key=?').get(key(task, review));
    return row ? JSON.parse(String(row.value)) : undefined;
}
export function saveClaim(db, record) {
    db.prepare('INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run(key(record.task, record.kind === 'review'), JSON.stringify(record));
}
export function dropClaim(db, task, review = false) {
    db.prepare('DELETE FROM meta WHERE key=?').run(key(task, review));
}
function current(c, t) {
    return !!t && !['completed', 'cancelled', 'awaiting_author'].includes(t.state) &&
        t.assignment?.id === c.assignment && t.assignmentGeneration === c.generation &&
        t.assignment.generation === c.generation && t.assignment.holder.sessionUuid.toLowerCase() === c.holder.sessionUuid.toLowerCase();
}
export function fileClock(db) {
    return Number(db.prepare("SELECT value FROM meta WHERE key='shift.filesClock'").get()?.value ?? 0);
}
// A file writer can have admitted a successor after the original lease
// expired. Inspect the pre-renewal assignment under the same writer lock.
export function guardFileLease(db, task) {
    const floor = fileClock(db);
    if (!floor || leaseFacts(task, floor).state !== 'expired')
        return;
    const claim = readClaim(db, task.id);
    if (claim && current(claim, task))
        fail('CLOCK_BEHIND', 'This file claim has expired. Let the clock catch up, recover the task and declare files again.');
}
export function claims(db, now, tick) {
    now = Math.max(now, fileClock(db));
    const entries = [];
    for (const prefix of ['shift.submitted', 'shift.file']) {
        for (const row of db.prepare('SELECT value FROM meta WHERE key>=? AND key<? ORDER BY key')
            .iterate(prefix + '.', prefix + '/')) {
            tick();
            const c = JSON.parse(String(row.value));
            if (c.kind !== 'review') {
                const t = seat(db, c.task);
                if (!current(c, t))
                    continue;
                const lease = leaseFacts(t, now).state;
                if (lease !== 'live')
                    c.kind = lease === 'expired' ? 'orphan' : 'unknown';
            }
            entries.push(c);
        }
    }
    return entries;
}
// Execute only as part of the task commit. Pending review is independent of
// the holder's seat and remains intact across release, transfer and expiry.
export function nativeFileChange(db, task, action) {
    if (!action)
        return;
    const claim = readClaim(db, task.id);
    if (claim && !current(claim, task))
        dropClaim(db, task.id);
    if (task.state === 'cancelled' || task.state === 'completed' || action === 'reopen' ||
        action === 'author_acceptance' || (action === 'technical_review' &&
        (!task.acceptance?.requiresAuthorAcceptance || task.currentTechnicalReview?.decision === 'rejected'))) {
        dropClaim(db, task.id, true);
    }
}
