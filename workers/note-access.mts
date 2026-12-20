// A note is context for an instruction. It never replaces the plan.
type Comment = { kind: string; id?: string; text?: string; createdAt?: string; author?: { sessionUuid?: string } }
type Update = { source: string; order: string; at: string; warning: string; excerpt?: string }
type Note = { by: string | null; at: string | null; text: string }
type Facts = { lastNote: Note | null; nextUpdate?: Update }

// Identical timestamps do not identify a comment. A legacy card without
// a causal marker already has an explicit unknown-order warning.
export function briefNote(comments: Comment[] | undefined, marker: { source: string; commentId?: string } | null,
  update?: Update): Note | null {
  const linked = update?.source === 'note' && marker?.source === 'note'
  const note = comments?.findLast(item => item.kind === 'note' && item.text &&
    (!linked || (marker.commentId !== undefined && item.id === marker.commentId)))
  return note?.text ? { by: note.author?.sessionUuid ?? null, at: note.createdAt ?? null, text: note.text } : null
}

// Put the original note first in the existing immutable detail. The pointer
// belongs only to that response and never enters a stored task or event.
export function noteAccess<T extends Facts>(facts: T) {
  const { lastNote, nextUpdate } = facts
  const linked = lastNote && nextUpdate?.source === 'note' && lastNote.at === nextUpdate.at
  const location = linked ? { noteOffset: 0 } : {}
  const hint = nextUpdate && { ...nextUpdate, ...location }
  const short = nextUpdate && { seeDetail: true, warning: nextUpdate.warning,
    ...(linked && { source: nextUpdate.source, order: nextUpdate.order, ...location }) }
  return {
    hint, short,
    detail(omitted: Partial<T> = {}) {
      return { ...(linked && { lastNote }), ...omitted, ...facts }
    },
  }
}
