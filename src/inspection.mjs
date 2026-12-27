import { compact, overview } from './workers/directive-view.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { requireValue } from './errors.mjs';
import { requireExecutionBudget } from './execution-context.mjs';
import { holderUuid, hasRevisionRoom, canAllocateAssignment, needsFinalReleaseInspection, leaseFacts, uncertainPeer, roleRank, validateRoleRegistry } from './roles.mjs';
import { taskStoreOptions } from './profile-composition.mjs';
import { openStore } from './store.mjs';
import { authorizeTaskOperation } from './task-operations.mjs';
import { shortenUtf8 } from './format.mjs';
import { writeRetainedDetails } from './detail-retention.mjs';

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('base64url').slice(0, 24);
export const uuid = holderUuid;
export const pending = task => task?.run && !['completed', 'failed'].includes(task.run.state);
export const terminal = task => ['completed', 'cancelled'].includes(task?.state);
export const stale = valid => requireValue(valid, 'INSPECTION_STALE',
  'Selection changed. Restart from the last completed point or restart the overview.');
export const checkHistory = valid => requireValue(valid, 'CHANGES_HISTORY',
  'Journal gap, reset or unavailable anchor. Inspect history and start again without after/page.');

// Bind the selection, not the clock. A renew can also replace --next and
// updatedAt without a revision. Unassigned rows have no such write path.
// Keep holder identity, generation, claim time and all other task facts.
export function pageTask(task) {
  if (!task?.assignment) return task;
  const { assignment, updatedAt, nextAction, nextUpdate, lastHolderWork, ...stable } = task;
  const { renewalNumber, renewedAt, expiresAt, progress, evidence, progressRef, ...claim } = assignment;
  return { ...stable, assignment: claim };
}

export function schema(changes) {
  const id = { type: 'string', minLength: 1, maxLength: 200 };
  const token = { type: 'string', minLength: 1, maxLength: 512 };
  return { type: 'object', additionalProperties: false, properties: {
    task: id, role: id, me: { type: 'boolean' }, page: token, ...(changes ? { after: token } : { stalls: { type: 'boolean' } }),
  } };
}

export function validateSelection(input, actor) {
  const selectors = ['task', 'role', 'me'].filter(k => Object.hasOwn(input, k));
  requireValue(selectors.length <= 1 && !(input.after && input.page) &&
    selectors.every(k => k === 'me' ? input.me === true :
      typeof input[k] === 'string' && input[k].trim() && input[k].length <= 200 && input[k].isWellFormed()) &&
    ['page', 'after'].every(k => input[k] === undefined || /^[a-zA-Z0-9_.-]{1,512}$/.test(input[k])),
  'INSPECTION_INPUT', 'Use one selector and one continuation at most.');
  requireValue(!input.me || uuid(actor), 'AGENT_ID_REQUIRED', 'Personal selection needs a caller.');
}

// A consistency check, never an authorization credential. Bind the authority
// and effective selector even when two projects have identical visible data.
function cursors(scope) {
  function encode(kind, fields) {
    const data = Buffer.from(JSON.stringify(fields)).toString('base64url');
    return data + '.' + digest([scope, kind, data]);
  }
  function decode(kind, token) {
    const [data, hash, extra] = token.split('.');
    requireValue(extra === undefined && hash === digest([scope, kind, data]), 'INSPECTION_CURSOR',
      'Wrong project, caller, selector or continuation. Reuse the original scope or start again.');
    return JSON.parse(Buffer.from(data, 'base64url').toString());
  }
  return { encode, decode };
}

export { inspect } from './workers/memory-view.mjs';
export function baseInspection(kind, profile, input, actor, context, fits, project) {
  validateSelection(input, actor);
  const registry = validateRoleRegistry(profile.roles ?? []);
  const options = taskStoreOptions(profile);
  const store = openStore({ ...options, operationContext: context, initialize: false, readOnly: true,
    rolePolicies: Object.fromEntries(registry.map(role => [role.id, role])),
    authorize: arg => {
      try { return authorizeTaskOperation(profile, arg, { directTaskClaim: true }); }
      catch (error) {
        if (error.code === 'ROLE_NOT_FOUND') return false;
        throw error;
      }
    } });
  try {
    const scope = [kind, profile.projectId, profile.root, options.dbPath, uuid(actor),
      input.task, input.role, input.me];
    const cursor = cursors(scope);
    const page = input.page && cursor.decode('page', input.page);
    const point = input.after && cursor.decode('after', input.after);
    const tick = () => requireExecutionBudget(context);
    const view = () => {
      tick();
      const { tasks, observedAt, rolePolicy } = store.getRoleContext([]);
      const now = Date.parse(observedAt);
      const roles = new Map((rolePolicy.header ? rolePolicy.roles : registry).map(r => [r.id, r]));
      const byId = new Map(tasks.map(t => [t.id, t]));
      requireValue(!input.task || byId.has(input.task), 'INSPECTION_TASK', 'Task unavailable.');
      const lease = task => leaseFacts(task, now);
      const selected = t => input.task ? input.task === t.id : input.role ? input.role === t.role
        : !input.me || uuid(t.assignment?.holder) === uuid(actor);
      const rank = t => roleRank(roles.get(t?.role));
      const order = (a, b) => rank(a) - rank(b) || a.priority - b.priority ||
        Buffer.compare(Buffer.from(a.id), Buffer.from(b.id));
      const orders = store.directives();
      const directives = orders.length ? overview(orders, actor, tasks.filter(selected), input) : undefined;
      return { tasks, byId, roles, now, observedAt, selected, lease, rank, order, orders, directives,
        full(task) {
          tick();
          const card = store.getTask(task.id);
          // A renewal does not change custody. Blockers samples the role
          // view and changes samples the full card, each as one observation.
          stale(card.revision === task.revision && card.assignmentGeneration === task.assignmentGeneration &&
            card.assignment?.id === task.assignment?.id &&
            (kind === 'blockers' || uuid(card.assignment?.holder) === uuid(task.assignment?.holder)));
          return card;
        } };
    };
    return project({ store, input, actor, tick, view, fits, cursor, page, point,
      publish: records => writeRetainedDetails(profile, records, { operationContext: context }) });
  } finally { store.close(); }
}

export function ownership(view, task) {
  const { state, sessionUuid, expiresAt } = view.lease(task);
  return { state: task.state, role: task.role ?? undefined, lease: state,
    holder: state === 'live' ? sessionUuid : undefined, expiresAt,
    ...(task.assignment && task.assignment.id == null && { assignmentIdMissing: true, lastHolder: sessionUuid }),
    ...(state === 'expired' && view.roles.has(task.role) && uncertainPeer(task, view.tasks, view.now)
      && { occupancy: 'ROLE_OCCUPANCY_UNKNOWN' }) };
}

export function runAdvice(task, now, actor) {
  if (task.revision === Number.MAX_SAFE_INTEGER && pending(task)) return 'Task revision exhausted. Escalate to coordinator';
  if (task.state === 'awaiting_author' && !pending(task)) return 'Request author decision';
  if (terminal(task) && !pending(task)) return task.state === 'completed'
    ? 'Completed. Inspect recorded evidence' : 'Cancelled. Inspect cancellation history';
  if (needsFinalReleaseInspection(task, now)) return 'Coordinator: task release only after verified completion or failure';
  if (pending(task) && (terminal(task) || !task.assignment || leaseFacts(task, now).state === 'expired')
      && !canAllocateAssignment(task, { afterClear: terminal(task) })) {
    return 'No safe assignment generation. Escalate to coordinator';
  }
  if (terminal(task) || task.state === 'awaiting_author') return 'Request authorized reopen, then fresh assignment';
  if (pending(task) && (!task.assignment || leaseFacts(task, now).state === 'expired') && !hasRevisionRoom(task, 'assign'))
    return 'Insufficient revisions for successor custody. Escalate to coordinator';
  if (!task.assignment && task.blocker && (task.blockerOrigin === 'administrative' || task.blocker !== 'reconciliation_required'))
    return 'Resolve external blocker before conditional claim';
  if (task.assignment === null) return 'Check eligibility for a conditional claim';
  const lease = leaseFacts(task, now);
  if (lease.state === 'expired') return 'Check authorized takeover';
  if (lease.state !== 'live' || task.assignment.id == null) return 'Check assignment with coordinator';
  if (lease.sessionUuid !== uuid(actor)) return 'Contact the authorized holder';
  return 'task resume';
}

// A final live holder can still verify. Only a task needing a new
// assignment is stranded, and only after any pending run is reconciled.
export function assignmentLimitAdvice(task, now) {
  if (!terminal(task) && !pending(task) && task.revision === Number.MAX_SAFE_INTEGER)
    return 'Task revision exhausted. Request authorized disposition';
  if (terminal(task) || task.state === 'awaiting_author' || pending(task) || canAllocateAssignment(task) ||
      !['unassigned', 'expired'].includes(leaseFacts(task, now).state)) return;
  return (task.resource ? 'Resource no longer held by this task. ' : '') +
    'Assignment generations exhausted. Verification outstanding. Request separate authorized disposition';
}

export function runInfo(task, view, actor) {
  if (!task?.run) return undefined;
  return { id: task.run.runId, state: task.run.state ?? 'unknown',
    action: pending(task) ? 'No restart. ' + runAdvice(task, view.now, actor)
      : task.run.state === 'failed' ? 'Inspect failure'
      : assignmentLimitAdvice(task, view.now) ?? 'Inspect result and task brief' };
}

// Try whole rows first. A shortened note is never an identifier. Use M13
// details only for a single irreducible row, never to store cursor state.
export function bounded({ fits, publish, tick }, headerAt, start, end, row, continuation) {
  const items = [];
  // A UUID has fixed ASCII width in both CLI and nested MCP JSON. Sizing
  // a discarded candidate must never consume quota or evict a live detail.
  const preview = () => 'details:00000000-0000-4000-8000-000000000000';
  let omitted;
  const output = (next, fields, write = preview) => {
    const grouped = [];
    for (const item of items) {
      const prior = grouped.at(-1);
      if (item.events && prior?.events && item.id === prior.id) {
        prior.events.push(...item.events);
        if (item.excerpts) prior.excerpts = true;
      } else grouped.push(item.events ? { ...item, events: [...item.events] } : item);
    }
    const header = headerAt(next, write);
    if (omitted) grouped[0] = { ...grouped[0], detail: write(omitted) };
    const value = { ...header, items: grouped, ...fields };
    if (header.directives && !fits(value)) value.directives = compact(header.directives);
    return value;
  };
  for (let i = start; i < end; i++) {
    tick();
    const render = row(i);
    const next = continuation(i + 1);
    let accepted = false;
    // Spend spare bytes on complete instructions before falling back to
    // excerpts. Probe actual wire encodings, including JSON-in-JSON on MCP.
    for (const limit of items.length ? [1536, 512, 240] : [1536, 1200, 1024, 768, 512, 384, 320, 256, 240, 96, 32]) {
      let clipped = false;
      const note = value => {
        if (typeof value !== 'string' || !value) return undefined;
        const text = shortenUtf8(value, limit);
        if (text !== value) clipped = true;
        return text;
      };
      const item = render(note, limit);
      if (clipped) item.excerpts = true;
      items.push(item);
      if (fits(output(i + 1, next))) { accepted = true; break; }
      items.pop();
    }
    if (!accepted) {
      if (items.length) break;
      const full = render(x => x, Infinity);
      omitted = full;
      const fallback = { omitted: 'Read details before acting' };
      items.push({ ...fallback, id: full.id, reasons: full.reasons, action: full.action,
        firstEvent: full.events?.[0]?.seq, lastEvent: full.events?.at(-1)?.seq });
      if (!fits(output(i + 1, next))) items[0] = { ...fallback, action: full.action };
      if (!fits(output(i + 1, next))) items[0] = fallback;
      break;
    }
  }
  const next = start + items.length;
  const fields = continuation(next);
  // Bind the final IDs before the last size check, then admit the entire
  // response in one retention lease. No checkpoint escapes a failed write.
  const records = [];
  const result = output(next, fields, value => {
    const id = randomUUID();
    records.push({ id, value });
    return 'details:' + id;
  });
  requireValue(fits(result), 'INSPECTION_SIZE', 'Identifiers exceed budget. Narrow the scope or shorten the RPC ID.');
  if (records.length) publish(records);
  return result;
}
