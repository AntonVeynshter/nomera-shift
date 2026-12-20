import { addressedTo } from './workers/addresses.mjs';
import { summarizeTask, shortenUtf8 } from './format.mjs';
import { assignmentExpiryMs, assignmentTimeMs } from './roles.mjs';
import { bounded, checkHistory, digest, inspect, ownership, pending, runInfo, stale, terminal, uuid } from './inspection.mjs';

// Store exposes ordered seeks, not a head operation. Find a fence with
// logarithmic single-record probes, then page only the requested interval.
function seek(store, seq) {
  const page = store.events({ afterSeq: seq - 1, limit: 1 });
  const event = page.items[0];
  checkHistory(!event || event.seq === seq);
  return event;
}

function head(store, low) {
  let high = low + 1;
  while (high <= Number.MAX_SAFE_INTEGER && seek(store, high)) {
    const step = high - low;
    low = high;
    high = Math.min(Number.MAX_SAFE_INTEGER, low + 2 * step);
    if (high === low) return low;
  }
  while (high - low > 1) {
    const mid = low + Math.floor((high - low) / 2);
    if (seek(store, mid)) low = mid;
    else high = mid;
  }
  return low;
}

function anchor(store, seq) {
  if (!seq) return '-';
  // A single event is its entire prefix. Longer imported prefixes can
  // share endpoints, so bind the immutable import digest read in the same
  // snapshot. Local appends have unique event IDs and never change origin.
  const { items: [event], origin } = store.events({ afterSeq: seq - 1, limit: 1, includeOrigin: true });
  checkHistory(event?.seq === seq);
  return seq === 1 ? digest(event) : digest([origin, event]);
}

const hidden = event => ['question_read', 'renew'].includes(event.action);

function eventBlock(store, start, through) {
  const limit = Math.min(64, through - start);
  const events = limit ? store.events({ afterSeq: start, limit }).items : [];
  checkHistory(events.length === limit && events.every((e, i) => e.seq === start + i + 1));
  return events;
}

// Role selection uses today's task roles, including for earlier events.
// Bind the tasks with visible events anywhere in this interval. Policy rows
// bind their own role IDs. A role edit on a quiet task must not force a restart.
function roleWindow(ctx, selected, after, through, start, events, previous) {
  const ids = selected.map(t => t.id).sort();
  const membership = digest(ids);
  if (previous?.[0] === membership) return previous;

  // Inspect the frozen range once, then only if the set of role members
  // changes. Stop once all selected tasks have contributed. Keep page reads
  // bounded and reuse the block already read for this reply.
  const remaining = new Set(ids);
  for (let pos = after; pos < through && remaining.size; pos += 64) {
    ctx.tick();
    const block = pos === start ? events : eventBlock(ctx.store, pos, through);
    for (const e of block)
      if (!hidden(e) && e.subjectKind !== 'role_policy') {
        remaining.delete(e.taskId);
        if (e.action === 'handoff') for (const id of e.details.address.to) remaining.delete(id);
      }
  }
  const participants = digest(ids.filter(id => !remaining.has(id)));
  stale(!ctx.page || previous?.[1] === participants);
  return [membership, participants];
}

function checkpoint(a, note) {
  if (!a?.progress || !uuid(a.holder) || !Number.isFinite(assignmentTimeMs(a.renewedAt))) return undefined;
  return { by: uuid(a.holder), at: a.renewedAt, progress: note(a.progress), evidence: note(a.evidence) };
}

function eventRank(e) {
  const d = e.details ?? {};
  if (['unknown', 'failed'].includes(d.inspectedState ?? d.observation?.state) ||
      d.technicalReview?.decision === 'rejected' || d.decision === 'rejected') return 0;
  if (e.action === 'comment') return d.kind === 'question' ? 1 : 3;
  return ['blocked', 'awaiting_author'].includes(d.stateAfter) || d.runId ? 1 : 2;
}

function change(e, card, note) {
  const d = e.details ?? {};
  const commentId = d.commentId ?? d.questionId;
  const comment = commentId && card?.comments?.find(c => c.id === commentId);
  const review = d.technicalReview;
  return { seq: e.seq, at: e.at, action: e.action, by: uuid(e.actor), kind: d.kind,
    ...(e.subjectKind === 'role_policy' && {
      policyRevision: e.afterRevision, changedRoles: d.changedRoleIds, removedRoles: d.removedRoleIds,
    }),
    ...(e.action === 'handoff' && { addressed: { kind: d.address.kind, previous: d.address.previous,
      recipients: d.address.to.length, next: note(d.address.next), see: 'handoff show' } }),
    from: d.stateBefore, to: d.stateAfter, fields: d.changedFields,
    previousHolder: uuid(d.previousAssignment?.holder), handoff: checkpoint(d.previousAssignment, note),
    ...(((e.action === 'wait' && d.released === true && !d.previousAssignment)
      || (e.action === 'author_acceptance' && d.decision === 'rejected' && !Object.hasOwn(d, 'previousAssignment'))
      || (d.previousAssignment && !uuid(d.previousAssignment.holder))) && { handoffGap: true }),
    reason: note(review?.rationale ?? d.explanation ?? d.reason),
    decision: review?.decision ?? d.decision, evidence: note(d.evidence),
    ...(d.nextAction && d.nextAction === card?.nextAction ? { sameNextAsNow: true } : { next: note(d.nextAction) }),
    run: d.runId, result: d.inspectedState ?? d.observation?.state,
    observed: d.observation?.observedAt, released: d.released, commentId,
    text: note(e.action === 'question_resolve' ? comment?.resolution?.text : comment?.text),
    ...(commentId && !comment && { textUnavailable: true }) };
}

// An old null ID can also mean no assignment. Follow only consecutive
// revisions of the same task and stop at the first ownership boundary.
// null proves absence, undefined calls for an explicit history gap.
function unnamedRecipient(event, later, task) {
  let current = event;
  for (const next of later) {
    if (next.taskId !== event.taskId || next.seq <= current.seq) continue;
    if (next.beforeRevision !== current.afterRevision || next.details?.assignmentBefore != null) return;
    const d = next.details ?? {};
    if (Object.hasOwn(d, 'unnamedHolderBefore')) return uuid({ sessionUuid: d.unnamedHolderBefore });
    if (Object.hasOwn(d, 'previousAssignment')) {
      const prior = d.previousAssignment;
      return prior === null ? null : prior?.id == null ? uuid(prior?.holder) : undefined;
    }
    if (next.action === 'claim') return d.continued ? uuid(next.actor) : null;
    if (d.assignmentAfter != null || !stationary(next)) return;
    current = next;
  }
  if (task?.revision !== current.afterRevision || task.assignment?.id != null) return;
  return task.assignment === null ? null : uuid(task.assignment?.holder);
}

function stationary(e) {
  return ['comment', 'question_read', 'question_resolve', 'edit', 'technical_review',
    'technical_acceptance', 'author_acceptance', 'launch', 'resume', 'bind_resource'].includes(e.action)
    || (e.action === 'wait' && e.details?.released === false);
}

// Assignment IDs can repeat on different imported tasks. Resolve a former
// recipient only by evidence for this task and this exact assignment.
function group(events, view, input, actor, store, through) {
  const holders = new Map(), lookedUp = new Map(), recipients = new Map();
  const key = (e, id) => JSON.stringify([e.taskId, id]);
  const holder = (e, id) => id && holders.get(key(e, id));
  function remember(e) {
    const d = e.details ?? {};
    const previous = d.previousAssignment;
    if (previous?.id) holders.set(key(e, previous.id), uuid(previous.holder));
    if (d.assignmentAfter && ['claim', 'takeover'].includes(e.action))
      holders.set(key(e, d.assignmentAfter), uuid(e.actor));
    const a = view.byId.get(e.taskId)?.assignment;
    if (a?.id) holders.set(key(e, a.id), uuid(a.holder));
  }
  let gap;
  if (input.me) {
    for (const e of events) remember(e);
    const stop = events.at(-1)?.seq;
    for (const e of events) {
      if (hidden(e)) continue;
      const { assignmentBefore, assignmentAfter, previousAssignment } = e.details ?? {};
      if ((previousAssignment && !uuid(previousAssignment.holder)) ||
        (e.action === 'author_acceptance' && e.details?.decision === 'rejected' &&
          !Object.hasOwn(e.details, 'previousAssignment'))) gap ??= e.seq;
      // Comments, decisions and edits can affect a holder other than their author.
      const unresolved = () => (assignmentBefore && !holder(e, assignmentBefore))
        || (assignmentAfter && !holder(e, assignmentAfter));
      if (!assignmentAfter && ['transfer', 'reassign'].includes(e.action)) gap ??= e.seq;
      const anonymous = assignmentBefore == null && assignmentAfter == null && stationary(e);
      if (anonymous && Object.hasOwn(e.details ?? {}, 'unnamedHolderBefore')) {
        const known = uuid({ sessionUuid: e.details.unnamedHolderBefore });
        if (known) recipients.set(e, known);
        else gap ??= e.seq;
        continue;
      }
      const resolve = later => unnamedRecipient(e, later, view.byId.get(e.taskId));
      let recipient = anonymous ? resolve(events) : null;
      if (!unresolved() && recipient !== undefined) {
        if (recipient) recipients.set(e, recipient);
        continue;
      }
      // At most one indexed lookahead per task in the 64-event block.
      // Do not emit future rows or use evidence past the frozen head.
      if (stop < through && !lookedUp.has(e.taskId)) {
        const next = store.events({ taskId: e.taskId, afterSeq: stop, limit: Math.min(64, through - stop) });
        const extra = next.items.filter(later => later.seq <= through);
        lookedUp.set(e.taskId, extra);
        for (const later of extra) remember(later);
      }
      if (anonymous && lookedUp.has(e.taskId)) recipient = resolve(events.concat(lookedUp.get(e.taskId)));
      if (recipient) recipients.set(e, recipient);
      if (unresolved() || recipient === undefined) gap ??= e.seq;
    }
  }
  const groups = new Map();
  let suppressed = 0;
  for (const e of events) {
    const d = e.details ?? {};
    if (hidden(e)) { suppressed++; continue; }
    const recipient = addressedTo(e, input, view.byId, actor);
    if (!recipient && input.task && input.task !== e.taskId) continue;
    if (input.role) {
      // Policy events have no task. The journal identifies affected roles
      // even when a role has since been removed from the current registry.
      if (e.subjectKind === 'role_policy') {
        if (!d.changedRoleIds?.includes(input.role) && !d.removedRoleIds?.includes(input.role)) continue;
      } else if (!recipient && input.role !== view.byId.get(e.taskId)?.role) continue;
    }
    if (!recipient && input.me && ![uuid(e.actor), uuid(d.previousAssignment?.holder), recipients.get(e),
      holder(e, d.assignmentBefore), holder(e, d.assignmentAfter)].includes(uuid(actor))) continue;
    const id = e.taskId ?? null;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push([e]);
  }
  const rows = [...groups.values()].sort((a, b) =>
    Math.min(...a.flat().map(eventRank)) - Math.min(...b.flat().map(eventRank))).flat();
  // Keep the relative order of transitions (including close/reopen), but
  // never bury a question or failure under a long series of neutral notes.
  return { rows: [...rows.filter(([e]) => eventRank(e) < 3),
    ...rows.filter(([e]) => eventRank(e) === 3)], suppressed, gap };
}

function current(view, task, actor) {
  // A renew may land after selection. Render lease, --next and checkpoint
  // together from the same full card after checking assignment identity.
  const card = view.full(task);
  const summary = summarizeTask(card, uuid(actor));
  return { card, render: note => ({ ...ownership(view, card), revision: card.revision,
    blocker: note(card.blocker), next: note(card.nextAction), run: runInfo(card, view, actor),
    ...(summary.nextUpdate && { nextUpdate: { ...summary.nextUpdate, excerpt: note(summary.nextUpdate.excerpt) } }),
    progress: checkpoint(card.assignment, note),
    questions: summary.unresolvedQuestions?.count ?? 'unknown',
    confirmed: card.lastConfirmed && { action: card.lastConfirmed.action,
      at: card.lastConfirmed.factualAt, by: uuid(card.lastConfirmed.by), evidence: note(card.lastConfirmed.evidence) },
  }) };
}

function riskRenderer(ctx, view, task) {
  const risk = { id: task.id, run: runInfo(task, view, ctx.actor), reason: shortenUtf8(task.blocker, 72) ||
    (view.lease(task).state === 'expired' ? 'expired' : task.state), next: shortenUtf8(task.nextAction, 96) };
  if (Buffer.byteLength(JSON.stringify(JSON.stringify(risk))) <= 360) return () => risk;
  const warning = pending(task) ? 'No restart. Inspect retained run.' : 'Review risk';
  const full = { ...risk, next: task.nextAction, blocker: task.blocker };
  return write => ({ warning, detail: write(full) });
}

export function projectChanges(ctx) {
  const { store, input, actor, cursor, point } = ctx;
  const page = ctx.page && Object.fromEntries(['initial', 'base', 'through', 'upper', 'watermark',
    'start', 'offset', 'snapshot', 'roleWindow'].map((key, index) => [key, ctx.page[index]]));
  const initial = page?.initial ?? !point;
  const [after, savedAnchor, since] = point ?? page?.base ?? [0, '-', 0];
  checkHistory(anchor(store, after) === savedAnchor);
  const through = page?.through ?? head(store, after);
  const upper = anchor(store, through);
  checkHistory(!page || upper === page.upper);
  const view = ctx.view();
  const watermark = page?.watermark ?? view.now;
  stale(view.now >= watermark && watermark >= since);
  const start = page?.start ?? (initial ? through : after);
  const events = eventBlock(store, start, through);
  const limit = events.length;
  const { rows, suppressed, gap } = group(events, view, input, actor, store, through);
  const stop = start + limit;
  const selected = view.tasks.filter(view.selected);
  const window = input.role && !initial && through - after > 64
    ? roleWindow(ctx, selected, after, through, start, events, page?.roleWindow) : undefined;
  const risks = selected.filter(t => pending(t) || (!terminal(t) &&
    (t.blocker || ['blocked', 'awaiting_author'].includes(t.state) || view.lease(t).state === 'expired')))
    .sort((a, b) => Number(Boolean(pending(b))) - Number(Boolean(pending(a))) || view.order(a, b));
  const risk = risks[0];
  // Page past positions in the ordered assignments, including quiet ones.
  // A first renewal can make an earlier position visible without shifting
  // any unread task. New claims after this interval belong to the next one.
  const sampleBlock = stop === through && (!initial || input.me || input.task);
  const slots = sampleBlock ? selected.filter(t => {
    if (initial && input.task) return true;
    if (!t.assignment) return false;
    const claimed = Date.parse(t.assignment.claimedAt);
    return !Number.isFinite(claimed) || claimed <= watermark;
  }).sort(view.order) : [];
  const snapshot = digest(['assignment-positions', view.orders, events, rows.map(group => group.map(e => e.seq)),
    slots.map(t => [t.id, t.assignmentGeneration, t.assignment?.id, uuid(t.assignment?.holder)])]);
  stale(!page?.snapshot || page.snapshot === snapshot);
  const resume = page?.offset ?? 0;
  stale(Number.isSafeInteger(resume) && resume >= 0 && resume <= rows.length + slots.length);

  // The checkpoint keeps the first page's time. A renewal after that time
  // can replace an older sample, even for an unread task. It stays eligible
  // again next interval, including when its position has already passed.
  const observations = [];
  for (let i = Math.max(0, resume - rows.length); i < slots.length; i++) {
    const t = slots[i], a = t.assignment;
    const renewed = assignmentTimeMs(a?.renewedAt), expiry = assignmentExpiryMs(a);
    const show = initial ? input.task || (input.me && a?.renewedAt)
      : (renewed >= since && renewed <= view.now) ||
        (!terminal(t) && expiry >= since && expiry <= watermark);
    if (show) observations.push(i);
  }
  const header = { ok: true, ...(view.directives && { directives: view.directives }), ...(initial && { baseline: 'Earlier history not scanned. Save point for --after.' }),
    after: initial ? undefined : after, through, scanned: limit ? [start + 1, stop] : undefined, suppressed,
    observedAt: view.observedAt, currentRisks: risks.length,
    coverage: 'Latest lease samples only. External activity/profile changes unknown.' +
      (input.me ? ' Partial: actor and evidenced holders.' : input.role ? ' Partial: current task role and recorded policy IDs.' : ''),
    ...(gap && { holderGap: 'Recipient unresolved. Read project history from --after-seq ' + (gap - 1) }),
    source: 'task show ID / history --after-seq (seq-1)' };
  // A candidate row may not fit. Only switch to its newer risk header
  // when sizing or emitting a response that actually includes that row.
  let riskIndex = Infinity, projectedRisk, sampledRisk;
  const samples = new Map();
  const headerAt = (next, write) => {
    if (!risk) return header;
    const render = next > riskIndex
      ? (sampledRisk ??= riskRenderer(ctx, view, samples.get(risk.id).card))
      : (projectedRisk ??= riskRenderer(ctx, view, risk));
    return { ...header, firstRisk: render(write) };
  };
  const total = rows.length + observations.length;
  const continuation = offset => {
    if (offset === total && stop === through) return { point: cursor.encode('after', [through, upper, watermark]) };
    const same = offset < total;
    // Event offsets stay block-relative. Once samples begin, save the
    // position just beyond the last emitted assignment, not a sample count.
    const next = offset <= rows.length ? offset : rows.length + observations[offset - rows.length - 1] + 1;
    return { page: cursor.encode('page', [initial, [after, savedAnchor, since], through, upper,
      watermark, same ? start : stop, same ? next : 0, same ? snapshot : null, ...(window ? [window] : [])]) };
  };
  return bounded(ctx, headerAt, Math.min(resume, rows.length), total, index => {
    const history = rows[index];
    const task = history ? view.byId.get(history[0].taskId) : slots[observations[index - rows.length]];
    if (task && !samples.has(task.id)) {
      samples.set(task.id, current(view, task, actor));
      if (task.id === risk?.id) riskIndex = index;
    }
    const { card, render } = samples.get(task?.id) ?? {};
    return note => ({ id: task?.id ?? history?.[0].taskId ?? null,
      events: history?.map(e => change(e, card, note)), now: render?.(note),
      ...(history && !task && { subject: history[0].subjectKind ?? 'unavailable' }),
      ...(!history && { observation: 'Latest sample, not a journal event' }) });
  }, continuation);
}

export function readChanges(...args) {
  return inspect('changes', ...args, projectChanges);
}
