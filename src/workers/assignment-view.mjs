import { assignmentConfirmationTimes, assignmentTimeMs, holderUuid, leaseFacts } from '../roles.mjs';
// A caller-supplied request ID may refer to a lost reply. Missing original
// operands cannot be recovered by looking up today's assignment.
export function missingRenewalFences(requestId, flags) {
    const missing = ['revision', 'assignment', 'generation']
        .filter((name) => flags[name] === undefined)
        .map((name) => '--' + name);
    const message = 'Missing ' + missing.join(', ') + ' with --request-id. Counter not checked. ' +
        'For a new renewal copy assignment.renewalNumber from task show (0 stays 0). ' +
        'For a lost reply inspect request show and preserve the original ID and all operands.';
    return ['REQUEST_REPLAY_UNAVAILABLE', message, {
            requestId, dispatched: false, indeterminate: true, reason: 'RENEWAL_FENCES_REQUIRED', missing,
        }];
}
export function renewalMessage(supplied, stored) {
    const direction = supplied > stored ? 'ahead of' : 'behind';
    return 'Supplied renewal number ' + supplied + ' is ' + direction + ' assignment.renewalNumber ' + stored +
        '. A fresh renewal takes the observed value without incrementing it.';
}
export function renewalConflict(details, uncertain = field(details, 'indeterminate') === true) {
    const supplied = field(details, 'expectedRenewalNumber');
    const stored = field(details, 'actualRenewalNumber');
    if (typeof supplied !== 'number' || typeof stored !== 'number' || supplied === stored ||
        !Number.isSafeInteger(supplied) || !Number.isSafeInteger(stored) || supplied < 0 || stored < 0)
        return {};
    return {
        message: renewalMessage(supplied, stored) + (uncertain
            ? ' Original outcome unknown. Inspect request show and keep the original ID and operands.' : ''),
        details: {
            expectedRenewalNumber: supplied,
            actualRenewalNumber: stored,
            ...(uncertain && { indeterminate: true, effect: 'unknown' }),
            ...(field(details, 'currentAttemptEffect') === 'absent' && { currentAttemptEffect: 'absent' }),
        },
    };
}
const workActions = new Set([
    'comment', 'question_resolve', 'handoff', 'launch',
    'wait', 'resume', 'technical_review', 'finish',
]);
// Keep a single observation per tenure, separate from the assignment fence.
// Renewals replace it with a checkpoint, even within the same clock tick.
export function recordHolderWork(card, before, actor, action, at) {
    const current = card.assignment;
    const previous = before?.assignment;
    if (!current || !previous || current.id !== previous.id || action === 'renew') {
        delete card.lastHolderWork;
        return;
    }
    const who = holderUuid(actor);
    if (who && who === holderUuid(current.holder) && who === holderUuid(previous.holder) && workActions.has(action))
        card.lastHolderWork = { action, at };
}
// Metadata projections must never invoke accessors or copy free-form bodies.
function field(value, key) {
    if (!value || typeof value !== 'object')
        return undefined;
    return Object.getOwnPropertyDescriptor(value, key)?.value;
}
function stamp(value) {
    const ms = assignmentTimeMs(value);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}
export function workMarker(task) {
    const marker = field(task, 'lastHolderWork');
    const action = field(marker, 'action');
    const at = stamp(field(marker, 'at'));
    return typeof action === 'string' && workActions.has(action) && at ? { action, at } : undefined;
}
export function assignmentStatus(task, now = Date.now()) {
    const raw = field(task, 'assignment');
    const renewal = field(raw, 'renewalNumber');
    const confirmation = Object.getOwnPropertyDescriptor(raw ?? {}, 'renewedAt');
    const assignment = raw == null ? raw : {
        id: field(raw, 'id'),
        holder: { sessionUuid: field(field(raw, 'holder'), 'sessionUuid') },
        expiresAt: field(raw, 'expiresAt'),
        claimedAt: field(raw, 'claimedAt'),
        renewalNumber: typeof renewal === 'number' ? renewal : undefined,
        ...(confirmation && { renewedAt: confirmation.value }),
    };
    const { state } = leaseFacts({ assignment }, now);
    const { lastConfirmationAt } = assignmentConfirmationTimes(assignment, 0);
    // Older stores have only the mandatory progress checkpoint on renewal.
    // Claim time and task.updatedAt (possibly another author's edit) are not work.
    const renewed = stamp(confirmation?.value);
    const lastWork = assignment ? workMarker(task) ?? (renewed ? { action: 'renew', at: renewed } : null) : null;
    return { state, expiresAt: stamp(assignment?.expiresAt), lastConfirmationAt, lastWork, activity: 'unknown' };
}
// Preserve complete identifiers and the original deadline at a hard byte
// boundary. The lease itself can carry the observations without a second
// expiry string or a second object wrapper.
export function inlineAssignmentStatus(assignment, status) {
    if (!assignment)
        return null;
    return { ...status, ...assignment };
}
