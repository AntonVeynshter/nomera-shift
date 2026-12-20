// Only a comparison with an instruction, never proof that the work succeeded.
// Retain at most one short progress excerpt. Notes stay in their own rows.
function excerpt(text) {
  if (typeof text !== 'string') return undefined;
  if (text.length <= 120) return text;
  const end = /[\uD800-\uDBFF]/.test(text[119]) ? 119 : 120;
  return text.slice(0, end) + '\u2026';
}

// Old cards lack causal markers. Their assignment time or updatedAt can
// reflect a handoff, so neither establishes when the plan actually changed.
function untracked(task, previous) {
  const note = Array.isArray(task.comments) && task.comments.findLast(item => item?.kind === 'note');
  const progress = task.assignment?.progress
    ? { text: task.assignment.progress, at: task.assignment.renewedAt } : previous;
  const candidates = [
    note && { source: 'note', at: note.createdAt, commentId: note.id },
    progress?.text && { source: 'progress', at: progress.at, excerpt: excerpt(progress.text) },
    task.lastConfirmed && { source: 'operation', at: task.lastConfirmed.recordedAt,
      excerpt: task.lastConfirmed.action },
  ].filter(item => item && typeof item.at === 'string' && Number.isFinite(Date.parse(item.at)));
  const latest = candidates.sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
  return latest && { ...latest, order: 'unknown' };
}

// Mutations already serialize the task and progress in the same commit.
// Use that order even for identical clock ticks and eventless renewals.
export function recordNextUpdate(task, before, operation, input, details, at) {
  if (!before) return;
  if (!task.nextAction) {
    delete task.nextUpdate;
    return;
  }
  if (before.nextAction !== task.nextAction ||
      (operation === 'renew' && Object.hasOwn(input, 'nextAction')) ||
      operation === 'reopen' || (before.currentTechnicalReview && !task.currentTechnicalReview &&
        before.nextUpdate?.source === 'review')) {
    task.nextUpdate = null;
    return;
  }
  if (operation === 'renew') {
    task.nextUpdate = { source: 'progress', at, excerpt: excerpt(task.assignment.progress) };
  } else if (operation === 'comment' && details.kind === 'note') {
    task.nextUpdate = { source: 'note', at, commentId: details.commentId };
  } else if (operation === 'question_resolve') {
    task.nextUpdate = { source: 'answer', at, excerpt: 'Question answered' };
  } else if (operation === 'technical_review') {
    task.nextUpdate = { source: 'review', at, excerpt: task.currentTechnicalReview.decision };
  } else if (operation === 'resume' && details.inspectedState === 'failed') {
    task.nextUpdate = { source: 'operation', at, excerpt: task.lastConfirmed.action };
  } else if (!Object.hasOwn(before, 'nextUpdate') && before.assignment?.progress &&
      before.assignment.id !== task.assignment?.id) {
    // Preserve an old checkpoint when a new holder inherits the same text.
    const update = untracked(before);
    if (update) task.nextUpdate = update;
  }
}

export function nextUpdate(task, previous) {
  if (!task.nextAction) return undefined;
  const update = Object.hasOwn(task, 'nextUpdate') ? task.nextUpdate : untracked(task, previous);
  if (!update || typeof update.at !== 'string' || !Number.isFinite(Date.parse(update.at)) ||
      !['progress', 'note', 'answer', 'operation', 'review'].includes(update.source)) return undefined;
  const { source, at } = update;
  let text = update.excerpt;
  if (source === 'note') {
    const comment = Array.isArray(task.comments) && task.comments.findLast(item =>
      item?.kind === 'note' && item.id === update.commentId);
    text = comment?.text;
  }
  return { source, at, order: update.order === 'unknown' ? 'unknown' : 'newer',
    ...(source === 'note' && text && { see: 'brief --task ID' }),
    excerpt: excerpt(text), warning: 'Check the update before repeating work.' };
}
