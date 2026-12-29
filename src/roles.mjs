/**
 * Pure role catalogue projections. Assignments are Shift lease records, not
 * evidence that a machine, developer, or process is currently active.
 * Candidate eligibility and every conditional claim remain the store's job.
 */
import { dependencyIds } from './dependency-ids.mjs';
import { recentFirst } from './workers/freshness.mjs';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isResourceId } from './platform-primitives.mjs';

const CRITICALITY = Object.freeze({ critical: 0, high: 1, normal: 2, low: 3 });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function holderUuid(holder) {
  const value = holder?.sessionUuid;
  return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : undefined;
}

const STATES = new Set(['open', 'in_progress', 'waiting', 'blocked', 'awaiting_author', 'completed', 'cancelled']);
const PRODUCTIVE = new Set(['open', 'in_progress', 'waiting', 'blocked']);
const CONTINUABLE = new Set(['open', 'in_progress', 'waiting']);
const FIELDS = new Set(['id', 'title', 'criticality', 'scope', 'resource', 'capacity', 'leaseMs', 'confirmationIntervalMs', 'description', 'instructions']);
const ROLE_ID_MAX_LENGTH = 200;
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const compareText = (a, b) => Buffer.compare(Buffer.from(a ?? ''), Buffer.from(b ?? ''));

export function roleJoinClaimInput() {
  return { continueExisting: true, selection: { kind: 'role-join-v1' } };
}

// Keep the existing Store serialization without coupling this pure projection to Store.
export function durableRoleSnapshot({ projectId, policyRevision, roles, tasks }, view, canonicalize, roleId = undefined, records = undefined) {
  const durable = {
    projectId, policyRevision, roles,
    tasks: tasks.map(task => ({
      id: task.id, revision: task.revision, role: task.role, state: task.state,
      assignment: task.assignment, resource: task.resource, blocker: task.blocker,
      priority: task.priority, createdAt: task.createdAt,
    })).sort((a, b) => Buffer.compare(Buffer.from(a.id), Buffer.from(b.id))),
  };
  return createHash('sha256').update(canonicalize({
    ...durable, view, ...(roleId === undefined ? {} : { roleId }),
    ...(view === 'holders' ? {
      holders: records.map(({ sessionUuid, taskId, assignmentId }) => [sessionUuid, taskId, assignmentId]),
    } : {}),
  })).digest('hex');
}

export class RoleError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'RoleError';
    this.code = code;
    this.details = details;
  }
}
function invalid(message, field, code = 'INVALID_ROLE_REGISTRY') {
  throw new RoleError(code, message, { field });
}
function string(value, field, max = 200) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    invalid(`${field} must be a nonempty string of at most ${max} characters.`, field);
  }
  return value;
}

/** Role IDs share the registry's Unicode and JavaScript string-length domain. */
export function isRoleId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= ROLE_ID_MAX_LENGTH
    && value.trim() === value;
}

/** The catalogue is project configuration; it grants no access by itself. */
export function validateRoleRegistry(raw = []) {
  if (!Array.isArray(raw)) invalid('roles must be an array.', 'roles');
  const ids = new Set();
  // Array.from visits holes so a missing definition fails at its original index.
  return Array.from(raw, (entry, index) => {
    const field = `roles[${index}]`;
    if (!isRecord(entry)) invalid('Every role must be an object.', field);
    for (const key of Object.keys(entry)) {
      if (!FIELDS.has(key)) invalid('Unknown role field.', `${field}.${key}`);
    }
    const id = string(entry.id, `${field}.id`, ROLE_ID_MAX_LENGTH);
    if (!isRoleId(id) || ids.has(id)) invalid('Role IDs must be unique and have no surrounding whitespace.', `${field}.id`);
    ids.add(id);
    const criticality = entry.criticality === undefined ? 'normal' : entry.criticality;
    if (typeof criticality !== 'string' || !Object.hasOwn(CRITICALITY, criticality)) invalid('Unknown role criticality.', `${field}.criticality`);
    const scope = entry.scope === undefined ? 'project' : entry.scope;
    if (!['project', 'resource'].includes(scope)) invalid('Role scope must be project or resource.', `${field}.scope`);
    const resource = entry.resource == null ? null : string(entry.resource, `${field}.resource`);
    if (resource !== null && !isResourceId(resource)) {
      invalid('Role resources must be portable IDs of 1–128 ASCII characters.', `${field}.resource`);
    }
    if ((scope === 'resource') !== (resource !== null)) invalid('Resource-scoped roles require a resource; project-scoped roles omit it.', `${field}.resource`);
    const capacity = entry.capacity === undefined ? 1 : entry.capacity;
    if (!Number.isSafeInteger(capacity) || capacity < 1) invalid('Role capacity must be a positive safe integer.', `${field}.capacity`);
    for (const timing of ['leaseMs', 'confirmationIntervalMs']) {
      if (entry[timing] !== undefined && (!Number.isSafeInteger(entry[timing]) || entry[timing] <= 0))
        invalid(`Role ${timing} must be a positive safe integer.`, `${field}.${timing}`);
    }
    return {
      id, title: string(entry.title === undefined ? id : entry.title, `${field}.title`, 500),
      criticality, scope, resource, capacity,
      ...(entry.leaseMs === undefined ? {} : { leaseMs: entry.leaseMs }),
      ...(entry.confirmationIntervalMs === undefined ? {} : { confirmationIntervalMs: entry.confirmationIntervalMs }),
      ...(entry.description === undefined ? {} : { description: string(entry.description, `${field}.description`, 2000) }),
      ...(entry.instructions === undefined ? {} : { instructions: string(entry.instructions, `${field}.instructions`, 10000) }),
    };
  });
}
function clock(value = Date.now()) {
  // An integer outside the Date range cannot describe a UTC observation,
  // even when compact coverage happens not to serialize it.
  if (!Number.isSafeInteger(value) || value < 0 || value > 8_640_000_000_000_000) {
    invalid('now must be a representable nonnegative millisecond timestamp.', 'now', 'INVALID_ROLE_INPUT');
  }
  return value;
}
function identity(actor) {
  if (actor == null) return null;
  if (!isRecord(actor) || typeof actor.sessionUuid !== 'string' || !UUID.test(actor.sessionUuid)) {
    invalid('actor.sessionUuid must be a UUID.', 'actor', 'INVALID_ROLE_INPUT');
  }
  return actor.sessionUuid.toLowerCase();
}
function taskList(tasks) {
  if (!Array.isArray(tasks)) invalid('tasks must be an array of complete task snapshots.', 'tasks', 'INVALID_ROLE_INPUT');
  const ids = new Set();
  for (const task of tasks) {
    if (!isRecord(task) || typeof task.id !== 'string' || !task.id || ids.has(task.id)) {
      invalid('Tasks must have distinct nonempty IDs.', 'tasks', 'INVALID_ROLE_INPUT');
    }
    ids.add(task.id);
  }
  return tasks;
}
// Consume the entire suffix. Native parsing can normalize minute 60 and
// ignore text following a zone. Only balanced trailing comments are inert.
function validTimeSuffix(suffix) {
  let tail = suffix.trimEnd();
  const comment = tail.indexOf('(');
  if (comment >= 0) {
    let depth = 0;
    for (let i = comment; i < tail.length; i++) {
      const ch = tail[i];
      if (ch === '(') depth++;
      else if (ch === ')') { if (--depth < 0) return false; }
      else if (!depth && !/\s/u.test(ch)) return false;
    }
    if (depth) return false;
    tail = tail.slice(0, comment).trimEnd();
  }
  if (tail.endsWith(',')) tail = tail.slice(0, -1).trimEnd();
  const clock = /^(?:T|\s+)(\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.(\d+))?)?(?:\s*(am|pm)\b)?/iu.exec(tail);
  if (clock) {
    const hour = Number(clock[1]), minute = Number(clock[2]), second = Number(clock[3] ?? 0);
    if (hour > 24 || minute > 59 || second > 59 ||
        (clock[5] && (hour === 0 || hour > 12)) ||
        (hour === 24 && (minute || second || /[1-9]/u.test(clock[4] ?? '')))) return false;
    tail = tail.slice(clock[0].length);
  }
  const zone = tail.trim();
  if (!zone || /^(?:Z|UT|UTC|GMT|[ECMP][SD]T)$/iu.test(zone)) return true;
  const offset = /^(?:(?:GMT|UTC)\s*)?[+-](\d{1,2})(?::?(\d{2}))?$/iu.exec(zone);
  return !!offset && Number(offset[1]) <= 23 && Number(offset[2] ?? 0) <= 59;
}

// Keep retained timestamp spellings and the full representable Date range.
// Date.parse may normalize an impossible written day before applying its offset.
export function assignmentTimeMs(value) {
  if (typeof value !== 'string') return Number.NaN;
  const written = value.trim();
  const iso = /^([+-]\d{6}|\d{4})-(\d{2})-(\d{2})(?=$|[TtZz\s])/u.exec(written);
  const numeric = /^(\d{1,6})([-./])(\d{1,2})\2(\d{1,6})(?=$|[TtZz\s])/u.exec(written);
  if (iso?.[1] === '-000000') return Number.NaN;
  let date = iso;
  if (!date && numeric) {
    // Native legacy ordering depends on the number, not its width.
    const first = Number(numeric[1]);
    date = first === 0 || first > 31 ? [numeric[0], first, numeric[3], numeric[4]]
      : [numeric[0], numeric[4], first, numeric[3]];
  }
  if (!date) {
    const named = /^(?:(?:mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)(?:,\s*|\s+))?(?:(\d{1,2})[\s,-]*([a-z]+)[\s,-]*(\d{1,6})|([a-z]+)[\s,-]*(\d{1,2})[\s,-]+(\d{1,6}))(?=$|[Zz\s])/iu.exec(written);
    if (!named) return Number.NaN;
    const label = (named[2] ?? named[4]).toLowerCase();
    const month = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']
      .findIndex(name => label === name || label === name.slice(0, 3) || (label === 'sept' && name === 'september')) + 1;
    date = [named[0], named[3] ?? named[6], month, named[1] ?? named[5]];
  }
  const year = Number(date[1]), month = Number(date[2]), day = Number(date[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > days[month - 1]) return Number.NaN;
  if (!validTimeSuffix(written.slice(date[0].length))) return Number.NaN;
  const parsed = Date.parse(value);
  // A legacy parse can reinterpret a four-digit year as a month or
  // a two-digit year. A zone or midnight can only cross one year.
  if (iso && Math.abs(new Date(parsed).getUTCFullYear() - year) > 1) return Number.NaN;
  return parsed;
}

export function assignmentExpiryMs(assignment) {
  return assignmentTimeMs(assignment?.expiresAt);
}

/** A read-only deadline from the last recorded confirmation, never from polling. */
export function assignmentConfirmationTimes(assignment, intervalMs) {
  if (intervalMs === undefined) return {};
  const renewed = isRecord(assignment) &&
    (Object.hasOwn(assignment, 'renewedAt') || assignment.renewalNumber > 0);
  const confirmed = assignmentTimeMs(renewed ? assignment.renewedAt : assignment?.claimedAt);
  const next = new Date(confirmed + intervalMs);
  return {
    lastConfirmationAt: Number.isFinite(confirmed) ? new Date(confirmed).toISOString() : null,
    nextConfirmationAt: Number.isFinite(next.getTime()) ? next.toISOString() : null,
  };
}

// An imported assignment without an ID can prove expiry, never live
// authority. Require the same generation on both sides of the task fence.
export function assignmentState(task, now) {
  const lease = leaseFacts(task, now);
  const assignment = task.assignment;
  if (assignment == null || assignment.id != null) return lease;
  if (lease.state === 'expired' && Number.isSafeInteger(now) && now >= 0
    && Number.isSafeInteger(assignment.generation) && assignment.generation >= 0
    && assignment.generation < Number.MAX_SAFE_INTEGER && assignment.generation === task.assignmentGeneration) return lease;
  return { state: 'unknown' };
}

export function leaseFacts(task, now) {
  if (task.assignment === null) return { state: 'unassigned' };
  const assignment = task.assignment;
  const holder = assignment?.holder;
  const expiresAt = assignmentExpiryMs(assignment);
  if (!isRecord(assignment) || (assignment.id != null && (typeof assignment.id !== 'string' || !assignment.id))
    || !isRecord(holder) || !holderUuid(holder) || !Number.isFinite(expiresAt)) {
    return { state: 'unknown' };
  }
  return {
    state: expiresAt > now ? 'live' : 'expired',
    sessionUuid: holderUuid(holder),
    name: typeof holder.name === 'string' ? holder.name : null,
    expiresAt: assignment.expiresAt, expiresMs: expiresAt,
  };
}
export function uncertainPeer(task, tasks, now) {
  return task.role && tasks.some(other => other.id !== task.id && other.role === task.role
    && PRODUCTIVE.has(other.state) && assignmentState(other, now).state === 'unknown');
}

function observedFence(task) {
  return {
    expectedRevision: Number.isSafeInteger(task.revision) && task.revision > 0 ? task.revision : null,
    assignmentId: typeof task.assignment?.id === 'string' && task.assignment.id ? task.assignment.id : null,
    assignmentGeneration: Number.isSafeInteger(task.assignmentGeneration) && task.assignmentGeneration >= 0
      ? task.assignmentGeneration : null,
  };
}
function priority(task) {
  return Number.isSafeInteger(task.priority) ? task.priority : Number.MAX_SAFE_INTEGER;
}
function time(task) {
  const value = Date.parse(task.createdAt);
  return Number.isFinite(value) ? value : Number.MAX_SAFE_INTEGER;
}
function compareTasks(a, b) {
  return priority(a) - priority(b) || time(a) - time(b) || compareText(a.id, b.id);
}
/** Shared catalogue order; unconfigured work remains after configured roles. */
export function roleRank(role) {
  return role ? CRITICALITY[role.criticality] : 4;
}

/**
 * Coverage retains non-completed task responsibility; only productive states
 * occupy seats or supply unassigned backlog. Missing/invalid observations remain
 * unknown. Reads never refresh an assignment.
 */
export function summarizeRoles(tasks, registry, { now = Date.now(), actor } = {}) {
  const at = clock(now), actorId = identity(actor);
  const roles = validateRoleRegistry(registry), records = taskList(tasks);
  const groups = new Map(roles.map(role => [role.id, { role, tasks: [] }]));
  for (const task of records) {
    const id = typeof task.role === 'string' && task.role ? task.role : null;
    if (!groups.has(id)) groups.set(id, { role: null, tasks: [] });
    groups.get(id).tasks.push(task);
  }
  const rows = [];
  for (const [id, group] of groups) {
    const { role } = group;
    const holders = new Map();
    let productiveUncertainty = false;
    const row = {
      id, title: role?.title ?? id ?? 'Unconfigured role', configured: role !== null,
      criticality: role?.criticality ?? null, scope: role?.scope ?? null,
      resource: role?.resource ?? null, capacity: role?.capacity ?? null,
      ...(role?.leaseMs === undefined ? {} : { leaseMs: role.leaseMs }),
      ...(role?.confirmationIntervalMs === undefined ? {} : { confirmationIntervalMs: role.confirmationIntervalMs }),
      source: 'shift_assignments', status: 'unknown',
      holders: [], activeTasks: 0, unassignedTasks: 0, expiredAssignments: 0,
      unknownAssignments: 0, unknownTasks: 0, resourceMismatches: 0,
      ownTaskIds: [], availableSlots: null, openTasks: [],
    };
    for (const task of group.tasks) {
      if (task.state === 'completed') continue;
      row.activeTasks += 1;
      const productive = PRODUCTIVE.has(task.state);
      if (!STATES.has(task.state)) row.unknownTasks += 1;
      if (role?.scope === 'resource' && task.resource !== role.resource) {
        row.resourceMismatches += 1;
        if (productive) productiveUncertainty = true;
      }
      const assignment = assignmentState(task, at);
      const confirmation = assignmentConfirmationTimes(task.assignment, role?.confirmationIntervalMs);
      const renewalNumber = task.assignment && Object.getOwnPropertyDescriptor(task.assignment, 'renewalNumber')?.value;
      row.openTasks.push({
        id: task.id, revision: task.revision ?? null, state: task.state,
        assignmentGeneration: observedFence(task).assignmentGeneration,
        title: task.title ?? null, declaredNextAction: task.nextAction ?? null,
        assignmentState: assignment.state, assignmentObservedAt: new Date(at).toISOString(),
        lastKnownAssignment: ['live', 'expired'].includes(assignment.state) ? {
          id: task.assignment.id ?? null,
          generation: task.assignment.id == null ? task.assignmentGeneration
            : Number.isSafeInteger(task.assignment.generation) && task.assignment.generation > 0
              ? task.assignment.generation : null,
          sessionUuid: assignment.sessionUuid, name: assignment.name, expiresAt: assignment.expiresAt,
          ...confirmation,
          ...(Number.isSafeInteger(renewalNumber) && renewalNumber >= 0 ? { renewalNumber } : {}),
          ...(task.assignment.preparation === true ? { preparation: true } : {}),
        } : null,
      });
      if (assignment.state === 'unknown') {
        row.unknownAssignments += 1;
        if (productive) productiveUncertainty = true;
        continue;
      }
      if (assignment.state === 'expired') { row.expiredAssignments += 1; continue; }
      // Author-wait and cancelled history stays in openTasks without taking a seat.
      if (!productive) continue;
      if (assignment.state === 'unassigned') { row.unassignedTasks += 1; continue; }
      let holder = holders.get(assignment.sessionUuid);
      if (!holder) {
        holder = { sessionUuid: assignment.sessionUuid, name: assignment.name, taskIds: [],
          expiresAt: assignment.expiresAt, expiresMs: assignment.expiresMs, ...confirmation };
        holders.set(assignment.sessionUuid, holder);
      } else if (role?.confirmationIntervalMs !== undefined) {
        if (holder.lastConfirmationAt === null || confirmation.lastConfirmationAt === null) {
          holder.lastConfirmationAt = null;
          holder.nextConfirmationAt = null;
        } else if (Date.parse(confirmation.lastConfirmationAt) > Date.parse(holder.lastConfirmationAt)) {
          Object.assign(holder, confirmation);
        }
      }
      holder.taskIds.push(task.id);
      // Compare normalized instants; Date.parse cannot read every retained legacy spelling.
      if (holder.expiresMs < assignment.expiresMs) {
        holder.expiresAt = assignment.expiresAt;
        holder.expiresMs = assignment.expiresMs;
      }
      if (assignment.sessionUuid === actorId) row.ownTaskIds.push(task.id);
    }
    row.openTasks.sort((a, b) => compareText(a.id, b.id));
    row.openTasksCoverage = {
      status: 'complete', expected: row.activeTasks, returned: row.openTasks.length, omitted: 0,
      scope: 'non-completed tasks in the supplied authority snapshot',
    };
    row.holders = Array.from(holders.values(), ({ expiresMs, ...holder }) => holder)
      .sort((a, b) => compareText(a.sessionUuid, b.sessionUuid));
    for (const holder of row.holders) holder.taskIds.sort(compareText);
    row.ownTaskIds.sort(compareText);
    // Historical uncertainty remains visible without obscuring known productive capacity.
    const unknown = !role || productiveUncertainty || row.unknownTasks;
    if (!unknown) {
      row.availableSlots = Math.max(0, role.capacity - row.holders.length);
      // Retained cancellation history without an operation is not recruiting demand.
      const noWork = group.tasks.every(task => task.state === 'completed'
        || (task.state === 'cancelled' && task.run === null));
      row.status = noWork ? 'no_work'
        : row.holders.length > role.capacity ? 'over_capacity'
        : row.holders.length === role.capacity ? 'covered'
        : row.holders.length > 0 ? 'understaffed'
        : row.expiredAssignments > 0 ? 'stale' : 'vacant';
    }
    rows.push(row);
  }
  return rows.sort((a, b) => (a.criticality === null ? 4 : CRITICALITY[a.criticality])
    - (b.criticality === null ? 4 : CRITICALITY[b.criticality]) || compareText(a.id, b.id));
}
function allowedSet(allowedRoleIds) {
  if (allowedRoleIds === undefined) return null;
  const reject = () => invalid('allowedRoleIds must be an array of role IDs.', 'allowedRoleIds', 'INVALID_ROLE_INPUT');
  if (!Array.isArray(allowedRoleIds)) reject();
  const allowed = new Set();
  for (const id of allowedRoleIds) {
    if (!isRoleId(id)) reject();
    allowed.add(id);
  }
  return allowed;
}

/** Candidates must already have passed the store's dependency/resource checks. */
export function rankRoleCandidates(candidates, registry, { allowedRoleIds, now } = {}) {
  if (!Array.isArray(candidates)) invalid('candidates must be an array.', 'candidates', 'INVALID_ROLE_INPUT');
  const roles = new Map(validateRoleRegistry(registry).map(role => [role.id, role]));
  const allowed = allowedSet(allowedRoleIds), seen = new Set(), ranked = [];
  for (const candidate of candidates) {
    if (!isRecord(candidate) || candidate.task == null) continue;
    const role = roles.get(candidate.roleId), task = candidate.task;
    if (!role || (allowed && !allowed.has(role.id))) continue;
    if (!isRecord(task) || typeof task.id !== 'string' || !task.id || task.role !== role.id) {
      invalid('Candidate role and complete task must agree.', 'candidates', 'INVALID_ROLE_INPUT');
    }
    if (role.scope === 'resource' && task.resource !== role.resource) continue;
    if (seen.has(task.id)) continue;
    seen.add(task.id);
    ranked.push({ roleId: role.id, role, task });
  }
  return ranked.sort((a, b) => recentFirst(now, a.task, b.task) || roleRank(a.role) - roleRank(b.role)
    || compareTasks(a.task, b.task) || compareText(a.roleId, b.roleId));
}

/**
 * Returns advice only. A mutation must use the observed revision and assignment
 * fence with the store's atomic check. Blocked/current author waits stay visible
 * in coverage but do not prevent recommending independent useful work.
 */
export function recommendRoleTask(tasks, registry, {
  now = Date.now(), actor, candidates = [], allowedRoleIds, continuationAdmission,
} = {}) {
  const at = clock(now), actorId = identity(actor);
  const roles = validateRoleRegistry(registry), records = taskList(tasks);
  const byId = new Map(roles.map(role => [role.id, role]));
  const byTaskId = new Map(records.map(task => [task.id, task]));
  const allowed = allowedSet(allowedRoleIds);
  const admittedOwn = continuationAdmission?.actorId === actorId
    && isDeepStrictEqual(continuationAdmission?.input, roleJoinClaimInput())
    ? new Set(continuationAdmission.taskIds) : new Set();
  const unwritable = new Set(continuationAdmission?.unwritableTaskIds);
  const ownAssignments = actorId === null ? [] : records.filter(task =>
    task.state !== 'completed' && assignmentState(task, at).state === 'live'
    && assignmentState(task, at).sessionUuid === actorId);
  // Idle continuation needs current admission for the actual join intent.
  // Preparation and existing-operation custody retain their existing handling.
  // Terminal run history does not bypass incomplete prerequisites.
  const own = ownAssignments.filter(task =>
    (!allowed || allowed.has(task.role)) && CONTINUABLE.has(task.state) && !task.blocker
    && !unwritable.has(task.id)
    && (task.assignment.preparation === true
      || (task.run !== null && !['completed', 'failed'].includes(task.run?.state))
      || ((task.run !== null || (admittedOwn.has(task.id) && canRecordContinuation(task)))
        && dependencyIds(task.dependencies)?.every(id => byTaskId.get(id)?.state === 'completed'))));
  own.sort((a, b) => roleRank(byId.get(a.role)) - roleRank(byId.get(b.role)) || compareTasks(a, b));
  let continuation = null;
  if (own.length) {
    continuation = { action: 'continue', roleId: own[0].role ?? null, task: own[0],
      ...observedFence(own[0]),
      reason: own[0].assignment.preparation === true
        ? 'Own preparation assignment; joining preserves its lease. Incomplete prerequisites still prevent task launch and finish.'
        : 'Own live assignment; continue or inspect its existing operation.' };
    const ownRole = byId.get(own[0].role);
    // Idle preparation may yield to critical work without changing its lease.
    // Completed author-wait runs are history, not unfinished operations.
    // Keep blocked, role-excluded and uncertain own operations fenced.
    const mayYield = own[0].assignment.preparation === true
      && ownRole && ownRole.criticality !== 'critical'
      && ownAssignments.every(task => task.run === null
        || (task.state === 'awaiting_author' && !task.blocker
          && task.run?.state === 'completed'
          && typeof task.run.runId === 'string' && task.run.runId.length > 0));
    if (!mayYield) return continuation;
  }
  // Keep public scope diagnostics. No-run off-resource records add no competing
  // holder when unassigned, expired or held by the actor seeking this work.
  const seatRecords = records.filter(task => {
    const role = byId.get(task.role);
    if (!(role?.scope === 'resource' && isResourceId(task.resource)
      && task.resource !== role.resource && PRODUCTIVE.has(task.state)
      && task.run === null)) return true;
    const assignment = assignmentState(task, at);
    return !(task.assignment === null || assignment.state === 'expired'
      || (assignment.state === 'live' && assignment.sessionUuid === actorId));
  });
  const rows = new Map(summarizeRoles(seatRecords, roles, { now: at, actor }).map(row => [row.id, row]));
  for (const candidate of rankRoleCandidates(candidates, roles, { allowedRoleIds, now: at })) {
    if (continuation && candidate.role.criticality !== 'critical') continue;
    const expired = assignmentState(candidate.task, at).state === 'expired';
    const row = rows.get(candidate.roleId);
    if (!row || row.status === 'unknown' || row.status === 'over_capacity') continue;
    if (row.availableSlots === 0 && !row.holders.some(holder => holder.sessionUuid === actorId)) continue;
    const action = expired ? 'takeover' : 'claim';
    return {
      action, roleId: candidate.roleId, task: candidate.task,
      ...observedFence(candidate.task),
      reason: `criticality=${candidate.role.criticality}; priority=${candidate.task.priority}; store-selected; ${action === 'takeover' ? 'explicit conditional takeover required' : 'conditional claim required'}`,
    };
  }
  if (continuation) return continuation;
  // Unknown operations still need their existing result reconciled. Preserve
  // independent-work priority, then expose this own continuation instead of no work.
  const reconciliation = actorId === null ? [] : records.filter(task => {
    if ((allowed && !allowed.has(task.role)) || task.state !== 'blocked'
      || task.blocker !== 'reconciliation_required' || task.blockerOrigin === 'administrative' || task.run?.state !== 'unknown'
      || typeof task.run?.runId !== 'string' || !task.run.runId) return false;
    const assignment = assignmentState(task, at);
    return assignment.state === 'live' && assignment.sessionUuid === actorId && !unwritable.has(task.id);
  });
  reconciliation.sort((a, b) => roleRank(byId.get(a.role)) - roleRank(byId.get(b.role)) || compareTasks(a, b));
  if (reconciliation.length) {
    return { action: 'continue', roleId: reconciliation[0].role ?? null, task: reconciliation[0],
      ...observedFence(reconciliation[0]),
      reason: 'Own live assignment requires reconciliation; inspect the existing run without starting another operation.' };
  }
  return null;
}

// A policy admission alone does not establish a writable observation.
export function canRecordContinuation(task) {
  const a = task.assignment;
  return typeof a?.id === 'string' && a.id.length <= 200 && Boolean(a.id.trim())
    && a.generation === task.assignmentGeneration
    && hasRevisionRoom(task, hasUnreconciledRun(task) ? 3 : 1);
}

export function hasRevisionRoom(task, steps) {
  // A fresh assignment of a pending operation also needs a terminal observation.
  const cost = steps === 'assign' ? (hasUnreconciledRun(task) ? 2 : 1) : steps;
  return Number.isSafeInteger(task.revision) && task.revision > 0 && task.revision <= Number.MAX_SAFE_INTEGER - cost;
}

// A new holder must still be able to leave. Clearing custody before a
// successor claim costs one more generation, even on a mandatory reopen.
export function canAllocateAssignment(task, { afterClear = false } = {}) {
  const generation = task.assignmentGeneration;
  return Number.isSafeInteger(generation) && generation >= 0
    && generation < Number.MAX_SAFE_INTEGER - (afterClear ? 2 : 1);
}

export function hasUnreconciledRun(task) {
  return Boolean(task.run && !['completed', 'failed'].includes(task.run.state));
}

// A second lease can expire after the last legal takeover. Only an
// explicitly fenced coordinator release can settle that stranded run.
export function needsFinalReleaseInspection(task, now) {
  return (task.assignmentGeneration === Number.MAX_SAFE_INTEGER - 1
      || task.revision === Number.MAX_SAFE_INTEGER - 1)
    && typeof task.assignment?.id === 'string' && task.assignment.id.length > 0
    && task.assignment.generation === task.assignmentGeneration
    && assignmentExpiryMs(task.assignment) <= now
    && ['open', 'in_progress', 'waiting', 'blocked'].includes(task.state)
    && hasUnreconciledRun(task);
}

// Named resources are exclusive within this project's coordination authority.
// An unknown expiry cannot prove release, even when the holder is unknown.
export function holdsResource(task, t) {
  return Boolean(hasUnreconciledRun(task)
    || (!['completed', 'cancelled', 'awaiting_author'].includes(task.state)
      && task.assignment && !(assignmentExpiryMs(task.assignment) <= t)));
}
