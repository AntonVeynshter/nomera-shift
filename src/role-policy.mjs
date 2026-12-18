import { requireValue, ShiftError } from './errors.mjs';
import { normalizeProjectOwnerState } from './project-owner.mjs';
import { isRoleId, validateRoleRegistry, assignmentState as roleAssignmentState } from './roles.mjs';

export const ROLE_POLICY_BATCH_LIMIT = 1000;
const SETTINGS_LIMIT = 256;
const PROJECT_OWNER_ROLE_ID = 'project.owner';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RESOURCE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DELTA_FIELDS = new Set(['upsert', 'remove', 'coordinatorSessionUuids', 'preparationClaimRoleIds']);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Array.every skips holes. Policy lists must actually contain each entry.
function everyEntry(values, accepts) {
  for (let index = 0; index < values.length; index++) {
    if (!Object.hasOwn(values, index) || !accepts(values[index])) return false;
  }
  return true;
}

function coordinators(value, code = 'INVALID_ROLE_POLICY') {
  requireValue(Array.isArray(value) && value.length <= SETTINGS_LIMIT &&
    everyEntry(value, id => typeof id === 'string' && UUID.test(id)), code,
  'Coordinator grants must contain at most 256 session UUIDs.');
  const result = value.map(id => id.toLowerCase());
  requireValue(new Set(result).size === result.length, code, 'Coordinator grants must be distinct.');
  return result;
}

function preparationRoles(value, code = 'INVALID_ROLE_POLICY') {
  requireValue(Array.isArray(value) && value.length <= SETTINGS_LIMIT &&
    everyEntry(value, isRoleId) && new Set(value).size === value.length, code,
  'Preparation grants must contain at most 256 distinct role IDs.');
  return [...value];
}

function definitions(value) {
  let roles;
  try { roles = validateRoleRegistry(value); }
  catch (error) {
    if (error?.name === 'RoleError') throw new ShiftError(error.code, error.message, error.details);
    throw error;
  }
  for (const role of roles) {
    requireValue(role.resource === null || RESOURCE_ID.test(role.resource), 'INVALID_ROLE_POLICY',
      'A resource-scoped role requires a portable resource ID of 1-128 ASCII characters.',
      { roleId: role.id, field: 'resource' });
  }
  return roles;
}

/** Normalize a fresh configuration proposal; no policy is activated here. */
export function normalizeRolePolicyDelta(input) {
  return normalizeRolePolicyDeltaInput(input);
}

/** Validate retained portable policy data without granting fresh authority. */
export function normalizeRetainedRolePolicyDelta(input) {
  return normalizeRolePolicyDeltaInput(input, true);
}

function normalizeRolePolicyDeltaInput(input, retained = false) {
  requireValue(record(input), 'INVALID_ROLE_POLICY', 'A role-policy delta must be an object.');
  for (const field of Object.keys(input)) requireValue(DELTA_FIELDS.has(field),
    'INVALID_ROLE_POLICY', 'Unknown role-policy delta field.', { field });
  const rawUpsert = input.upsert === undefined ? [] : input.upsert;
  const remove = input.remove === undefined ? [] : input.remove;
  requireValue(Array.isArray(rawUpsert) && Array.isArray(remove) &&
    rawUpsert.length + remove.length <= ROLE_POLICY_BATCH_LIMIT, 'INVALID_ROLE_POLICY',
  'A role-policy delta may affect at most 1000 distinct roles.');
  requireValue(everyEntry(remove, isRoleId) && new Set(remove).size === remove.length,
    'INVALID_ROLE_POLICY', 'Removed role IDs must be valid and distinct.');
  const upsert = definitions(rawUpsert);
  if (!retained) {
    requireValue(upsert.every(role => role.id !== PROJECT_OWNER_ROLE_ID),
      'PROJECT_OWNER_NOT_WORKER_ROLE',
      'project.owner is managed by trusted owner policy, not by worker-role configuration.');
  }
  const upsertIds = new Set(upsert.map(role => role.id));
  requireValue(remove.every(id => !upsertIds.has(id)), 'INVALID_ROLE_POLICY',
    'A role cannot be upserted and removed in the same delta.');
  return {
    upsert,
    remove: [...remove],
    ...(Object.hasOwn(input, 'coordinatorSessionUuids')
      ? { coordinatorSessionUuids: coordinators(input.coordinatorSessionUuids) } : {}),
    ...(Object.hasOwn(input, 'preparationClaimRoleIds')
      ? { preparationClaimRoleIds: preparationRoles(input.preparationClaimRoleIds) } : {}),
  };
}

/** A missing header is null, never a fabricated revision or empty catalogue. */
export function normalizeRolePolicyHeader(value, { projectId } = {}) {
  if (value === null) return null;
  const code = 'INVALID_ROLE_POLICY_SNAPSHOT';
  requireValue(record(value) && Number.isSafeInteger(value.revision) && value.revision > 0 &&
    Number.isSafeInteger(value.roleCount) && value.roleCount >= 0, code,
  'A policy header requires a positive revision and a nonnegative role count.');
  return {
    revision: value.revision,
    roleCount: value.roleCount,
    coordinatorSessionUuids: coordinators(value.coordinatorSessionUuids, code),
    preparationClaimRoleIds: preparationRoles(value.preparationClaimRoleIds, code),
    ...(Object.hasOwn(value, 'projectOwner')
      ? { projectOwner: normalizeProjectOwnerState(value.projectOwner, { projectId }) } : {}),
  };
}

export function assertRolePolicyRevision(header, expectedPolicyRevision, options = {}) {
  const current = normalizeRolePolicyHeader(header, options);
  requireValue(expectedPolicyRevision === null ||
    (Number.isSafeInteger(expectedPolicyRevision) && expectedPolicyRevision > 0),
  'ROLE_POLICY_REVISION_REQUIRED', 'Supply the observed policy revision, or explicit null for unknown.');
  const actualPolicyRevision = current?.revision ?? null;
  requireValue(expectedPolicyRevision === actualPolicyRevision, 'ROLE_POLICY_REVISION_CONFLICT',
    'The effective role policy changed since it was observed.',
    { expectedPolicyRevision, actualPolicyRevision });
  return current;
}

/**
 * The trusted configuration binds permitted role IDs; Store supplies an actual
 * held task from its current read view. UUID header/bootstrap fields are retained
 * history, never a fresh permission. Receipt replay precedes this fresh check.
 */
export function assertRolePolicyUpdateAuthority(header, context, authority = {}) {
  const current = normalizeRolePolicyHeader(header, { projectId: context?.projectId });
  const projectId = context?.projectId, actorId = context?.actor?.sessionUuid;
  requireValue(typeof projectId === 'string' && projectId.trim().length > 0 && projectId.length <= 200 &&
    typeof actorId === 'string' && UUID.test(actorId), 'INVALID_ROLE_POLICY',
  'Policy planning requires the bound project and an actor session UUID.');
  requireValue(record(authority) && authority.projectId === projectId && authority.authorized === true,
    'NOT_AUTHORIZED', 'The selected project did not explicitly authorize role_policy_update.');
  const task = authority.task, assignment = task?.assignment, observedAt = authority.now;
  requireValue(task?.role !== PROJECT_OWNER_ROLE_ID, 'NOT_AUTHORIZED',
    'project.owner requires authenticated owner authority, not a worker-role assignment.');
  requireValue(Array.isArray(authority.roleIds) && authority.roleIds.length <= SETTINGS_LIMIT &&
    authority.roleIds.every(isRoleId) && new Set(authority.roleIds).size === authority.roleIds.length &&
    record(task) && authority.roleIds.includes(task.role),
  'NOT_AUTHORIZED', 'A held role explicitly bound by the trusted project configuration is required.');
  const lease = Number.isSafeInteger(observedAt) && observedAt >= 0
    ? roleAssignmentState(task, observedAt) : { state: 'unknown' };
  requireValue(task.projectId === projectId && typeof task.id === 'string' && task.id.length > 0 &&
    Number.isSafeInteger(task.revision) && task.revision > 0 &&
    ['open', 'in_progress', 'waiting', 'blocked'].includes(task.state) &&
    lease.state === 'live' && lease.sessionUuid === actorId.toLowerCase() &&
    Number.isSafeInteger(assignment?.generation) && assignment.generation > 0 &&
    task.assignmentGeneration === assignment.generation,
  'NOT_AUTHORIZED', 'Fresh role administration requires the actor current live held assignment and generation.');
  if (current !== null) {
    requireValue(current.roleCount > 0 && record(authority.role) && authority.role.id === task.role,
      'NOT_AUTHORIZED', 'The held authority role is retired or absent from the current durable policy.');
    const definition = definitions([authority.role])[0];
    requireValue(definition.scope !== 'resource' || definition.resource === task.resource,
      'NOT_AUTHORIZED', 'The held authority task must match the current role resource scope.');
  }
  return {
    roleId: task.role, taskId: task.id, assignmentId: assignment.id,
    assignmentGeneration: assignment.generation, validUntilMs: lease.expiresMs,
  };
}

function assertFutureRoleAuthority(header, delta, authority) {
  const trusted = new Set(authority.roleIds);
  const observed = header === null ? [] : authority.roles;
  requireValue(Array.isArray(observed) && observed.length <= SETTINGS_LIMIT,
    'INVALID_ROLE_POLICY_SNAPSHOT', 'The current authority definitions must be a bounded snapshot.');
  const future = new Set(definitions(observed).map(role => role.id));
  requireValue([...future].every(id => trusted.has(id)), 'INVALID_ROLE_POLICY_SNAPSHOT',
    'The authority snapshot must contain only trusted role IDs.');
  for (const id of delta.remove) future.delete(id);
  for (const role of delta.upsert) if (trusted.has(role.id)) future.add(role.id);
  // Project owner uses its signed path and cannot hold an ordinary worker seat.
  future.delete(PROJECT_OWNER_ROLE_ID);
  requireValue(future.size > 0, 'INVALID_ROLE_POLICY',
    'The resulting policy must retain a configured trusted authority role.');
}

/**
 * Pure bounded plan. selectedRoles contains one {id, role} for each affected ID;
 * role:null means absence verified in the same storage snapshot. authority.roles
 * contains the current definitions selected for all configured trusted role IDs
 * in that snapshot. The caller must obtain replay first and commit this plan with
 * the original observed revision, event and receipt under M01's writer.
 * This module performs no I/O or callbacks.
 */
export function planRolePolicyUpdate(snapshot, input, context, authority) {
  requireValue(record(snapshot), 'INVALID_ROLE_POLICY_SNAPSHOT', 'A policy snapshot is required.');
  const header = assertRolePolicyRevision(snapshot.header, context?.expectedPolicyRevision,
    { projectId: context?.projectId });
  assertRolePolicyUpdateAuthority(header, context, authority);
  const plan = planRolePolicyDelta(snapshot, input, context);
  assertFutureRoleAuthority(header, plan, authority);
  return plan;
}

/** Data planning only. Store must establish fresh authority before using this plan. */
export function planRolePolicyDelta(snapshot, input, context) {
  requireValue(record(snapshot), 'INVALID_ROLE_POLICY_SNAPSHOT', 'A policy snapshot is required.');
  requireValue(typeof context?.projectId === 'string' && context.projectId.trim().length > 0 &&
    context.projectId.length <= 200, 'INVALID_ROLE_POLICY', 'Use the bound selected project.');
  const header = assertRolePolicyRevision(snapshot.header, context?.expectedPolicyRevision,
    { projectId: context.projectId });
  const delta = normalizeRolePolicyDelta(input);
  const affectedRoleIds = [...delta.upsert.map(role => role.id), ...delta.remove];
  const affected = new Set(affectedRoleIds);
  requireValue(Array.isArray(snapshot.selectedRoles) && snapshot.selectedRoles.length === affected.size,
    'INVALID_ROLE_POLICY_SNAPSHOT', 'The snapshot must cover every affected role exactly once.');
  const before = new Map();
  for (const entry of snapshot.selectedRoles) {
    requireValue(record(entry) && isRoleId(entry.id) && affected.has(entry.id) && !before.has(entry.id) &&
      (entry.role === null || record(entry.role)), 'INVALID_ROLE_POLICY_SNAPSHOT',
    'Selected role records require distinct requested IDs and an explicit value or absence.');
    const role = entry.role === null ? null : definitions([entry.role])[0];
    requireValue(role === null || role.id === entry.id, 'INVALID_ROLE_POLICY_SNAPSHOT',
      'A selected role record must match its requested ID.');
    before.set(entry.id, role);
  }
  const knownRows = [...before.values()].filter(role => role !== null).length;
  requireValue(knownRows <= (header?.roleCount ?? 0), 'INVALID_ROLE_POLICY_SNAPSHOT',
    'Selected rows cannot contradict an unknown or smaller catalogue.');
  const added = delta.upsert.filter(role => before.get(role.id) === null).length;
  const removedRoleIds = delta.remove.filter(id => before.get(id) !== null);
  const revision = (header?.revision ?? 0) + 1;
  const roleCount = (header?.roleCount ?? 0) - removedRoleIds.length + added;
  requireValue(Number.isSafeInteger(revision) && revision > 0, 'REVISION_EXHAUSTED',
    'The policy revision exceeded the safe range.');
  requireValue(Number.isSafeInteger(roleCount) && roleCount >= 0, 'INVALID_ROLE_POLICY_SNAPSHOT',
    'The resulting policy role count is outside its supported range.');
  return {
    header: {
      revision,
      roleCount,
      coordinatorSessionUuids: delta.coordinatorSessionUuids ?? header?.coordinatorSessionUuids ?? [],
      preparationClaimRoleIds: delta.preparationClaimRoleIds ?? header?.preparationClaimRoleIds ?? [],
      ...(header !== null && Object.hasOwn(header, 'projectOwner') ? { projectOwner: header.projectOwner } : {}),
    },
    upsert: delta.upsert,
    remove: delta.remove,
    removedRoleIds,
    affectedRoleIds,
  };
}

/**
 * Interpret M01's current indexed occupancy; do not scan tasks or infer seats.
 * occupied excludes the replaced task, and holderPresent says whether the
 * proposed holder already occupies another productive seat in this same role.
 * Holder continuation/renewal and lease/run transitions remain with their owners.
 */
export function rolePolicyAdmission({ projectId, header, roleId, role, resourceId = null, occupancy } = {}) {
  const policy = normalizeRolePolicyHeader(header, { projectId });
  const policyRevision = policy?.revision ?? null;
  if (roleId === null) return { available: true, policyRevision, configured: false, coverage: 'not_applicable' };
  requireValue(isRoleId(roleId), 'INVALID_ROLE_POLICY', 'A named admission requires a valid role ID.');
  if (policy === null) return {
    available: false, policyRevision, configured: false, coverage: 'unknown', reason: 'ROLE_POLICY_UNKNOWN',
  };
  if (policy.roleCount === 0) {
    requireValue(role === null, 'INVALID_ROLE_POLICY_SNAPSHOT', 'An empty catalogue cannot contain a selected role.');
  }
  if (role === null) return {
    available: false, policyRevision, configured: false, coverage: 'complete', reason: 'ROLE_NOT_CONFIGURED',
  };
  requireValue(record(role), 'INVALID_ROLE_POLICY_SNAPSHOT', 'The selected role must be present or explicitly absent.');
  const definition = definitions([role])[0];
  requireValue(definition.id === roleId, 'INVALID_ROLE_POLICY_SNAPSHOT', 'The selected role ID does not match admission.');
  const base = { policyRevision, configured: true, roleId, capacity: definition.capacity };
  if (roleId === PROJECT_OWNER_ROLE_ID) return {
    ...base, available: false, coverage: 'complete', reason: 'PROJECT_OWNER_NOT_WORKER_ROLE',
  };
  if (definition.scope === 'resource' && resourceId !== definition.resource) return {
    ...base, available: false, coverage: 'complete', reason: 'ROLE_RESOURCE_MISMATCH',
  };
  if (occupancy?.complete !== true) return {
    ...base, available: false, coverage: 'unknown', availableSlots: null, reason: 'ROLE_OCCUPANCY_UNKNOWN',
  };
  requireValue(Number.isSafeInteger(occupancy.occupied) && occupancy.occupied >= 0 &&
    typeof occupancy.holderPresent === 'boolean', 'INVALID_ROLE_POLICY_SNAPSHOT',
  'Complete occupancy requires a distinct-holder count and the proposed holder membership.');
  const { occupied, holderPresent } = occupancy;
  const available = holderPresent ? occupied <= definition.capacity : occupied < definition.capacity;
  return {
    ...base, available, coverage: 'complete', occupied,
    availableSlots: Math.max(0, definition.capacity - occupied),
    overCapacity: occupied > definition.capacity,
    ...(available ? {} : { reason: 'ROLE_BUSY' }),
  };
}
