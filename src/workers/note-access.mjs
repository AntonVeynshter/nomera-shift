// Identical timestamps do not identify a comment. A legacy card without
// a causal marker already has an explicit unknown-order warning.
export function briefNote(comments, marker, update) {
    const linked = update?.source === 'note' && marker?.source === 'note';
    const note = comments?.findLast(item => item.kind === 'note' && item.text &&
        (!linked || (marker.commentId !== undefined && item.id === marker.commentId)));
    return note?.text ? { by: note.author?.sessionUuid ?? null, at: note.createdAt ?? null, text: note.text } : null;
}
// Put the original note first in the existing immutable detail. The pointer
// belongs only to that response and never enters a stored task or event.
export function noteAccess(facts) {
    const { lastNote, nextUpdate } = facts;
    const linked = lastNote && nextUpdate?.source === 'note' && lastNote.at === nextUpdate.at;
    const location = linked ? { noteOffset: 0 } : {};
    const hint = nextUpdate && { ...nextUpdate, ...location };
    const short = nextUpdate && { seeDetail: true, warning: nextUpdate.warning,
        ...(linked && { source: nextUpdate.source, order: nextUpdate.order, ...location }) };
    return {
        hint, short,
        detail(omitted = {}) {
            return { ...(linked && { lastNote }), ...omitted, ...facts };
        },
    };
}
