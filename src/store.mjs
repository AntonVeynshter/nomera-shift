import { createRequire } from 'node:module';
import { observeNext } from './workers/pickup.mjs';
import { decisionGuard } from './workers/look-access.mjs';
import { inactive, recentFirst } from './workers/freshness.mjs';
import { overview, stopped, taskNotice } from './workers/directive-view.mjs';
import { withQueue } from './workers/queue-state.mjs';
import { liveBasis, assertSeparate, consumeGrant, authorizedGrant } from './workers/review-authority.mjs';
import { addresses, notice } from './workers/addresses.mjs';
import { recordHolderWork, renewalMessage, renewalConflict } from './workers/assignment-view.mjs';
import { recordNextUpdate } from './next-update.mjs';
import { dependencyIds } from './dependency-ids.mjs';
import { createSqliteClient } from './sqlite-client.mjs';
import { validateTechnicalReviewEvent, resolveTechnicalReviewEvent } from './technical-review-binding.mjs';
import { createExecutionContext, remainingExecutionMs, requireExecutionBudget } from './execution-context.mjs';
import { normalizeSqliteInventoryPage, projectSqliteInventory } from './sqlite-inventory.mjs';
import { normalizeTaskHistoryPage } from './sqlite-history.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { isRoleId, roleRank, holderUuid, canRecordContinuation, hasRevisionRoom, canAllocateAssignment, assignmentExpiryMs, assignmentState as roleAssignmentState,
  hasUnreconciledRun, holdsResource, needsFinalReleaseInspection } from './roles.mjs';
import { normalizeRolePolicyDelta, normalizeRolePolicyHeader, assertRolePolicyRevision, assertRolePolicyUpdateAuthority, planRolePolicyUpdate, planRolePolicyDelta, rolePolicyAdmission } from './role-policy.mjs';
import { captureProjectOwnerRequest, authorizeProjectOwnerRequest, projectOwnerCommitDeadline, bindProjectOwnerAdministrativeContext, clearProjectOwnerAdministrativeContext } from './project-owner-store.mjs';
import { captureProjectOwnerPolicyRequest, planProjectOwnerPolicyUpdate } from './project-owner-policy.mjs';
import { assertManualCriterion, isManualCriterion, independentReviewPolicy, assertIndependentReviewer, pinIndependentReviewSubject, manualReviewerRoles, liveReviewerSeat } from './manual-review-policy.mjs';

export class StoreError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
    this.details = details;
  }
}

const fail = (code, message, details) => { throw new StoreError(code, message, details); };
const copy = value => JSON.parse(JSON.stringify(value));
const iso = ms => new Date(ms).toISOString();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RESOURCE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const STATES = new Set(['open', 'in_progress', 'waiting', 'blocked', 'awaiting_author', 'completed', 'cancelled']);
const RENEWAL_GUARD_ERRORS = new Set([
  'REVISION_CONFLICT', 'STALE_ASSIGNMENT', 'RENEWAL_CONFLICT',
  'ASSIGNMENT_EXPIRED', 'ASSIGNMENT_EXPIRY_UNKNOWN', 'RENEWAL_NUMBER_UNKNOWN',
  'TASK_FINALIZED', 'TASK_NOT_FOUND', 'NOT_AUTHORIZED',
]);

function text(value, field, max = 10000) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    fail('INVALID_INPUT', `${field} must be a nonempty string of at most ${max} characters.`, { field });
  }
  return value;
}

function taskRoleId(value) {
  if (!isRoleId(value)) {
    fail('INVALID_INPUT', 'role must be a nonempty string of at most 200 characters without surrounding whitespace.', { field: 'role' });
  }
  return value;
}

function actorOf(value) {
  if (!holderUuid(value)) {
    fail('INVALID_ACTOR', 'actor.sessionUuid must be a UUID.');
  }
  return {
    sessionUuid: value.sessionUuid.toLowerCase(),
    name: text(value.name, 'actor.name', 200),
    role: value.role == null ? null : text(value.role, 'actor.role', 200),
  };
}

const holderSessionUuid = holder => holderUuid(holder) ?? null;

// Capacity excludes the replaced task. Validate its own lease in both
// candidate selection and fresh takeover, after historical replay.
function takeoverLeaseRefusal(assignment, now) {
  if (!(assignmentExpiryMs(assignment) <= now)) return 'ASSIGNMENT_NOT_EXPIRED';
  return holderSessionUuid(assignment.holder) === null ? 'ASSIGNMENT_HOLDER_UNKNOWN' : null;
}

export function canonicalJSON(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${Array.from(value, canonicalJSON).join(',')}]`;
  if (value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJSON(value[key])}`).join(',')}}`;
  }
  fail('INVALID_INPUT', 'Inputs must contain JSON values only.');
}

function acceptedCriterion(value) {
  const acceptance = typeof value === 'string' ? { criterion: value } : value;
  if (!acceptance || typeof acceptance !== 'object' || Array.isArray(acceptance)) {
    fail('INVALID_INPUT', 'acceptance must be a string or an object containing criterion.');
  }
  const criterion = acceptance.criterion;
  if (typeof criterion === 'string') text(criterion, 'acceptance.criterion', 100000);
  else if (!criterion || typeof criterion !== 'object' || Array.isArray(criterion) || !Object.keys(criterion).length) {
    fail('INVALID_INPUT', 'acceptance.criterion must be a nonempty string or object.');
  }
  if (Object.hasOwn(acceptance, 'requiresAuthorAcceptance') && typeof acceptance.requiresAuthorAcceptance !== 'boolean') {
    fail('INVALID_INPUT', 'acceptance.requiresAuthorAcceptance must be a boolean.');
  }
  if (isManualCriterion(criterion)) assertManualCriterion(criterion);
  return { ...copy(acceptance), requiresAuthorAcceptance: acceptance.requiresAuthorAcceptance === true };
}


// Retain only the existing public deployment binding, never an arbitrary native
// criterion. Incompatible native criteria remain accepted without replay pins.
function originalDeploymentPins(criterion, projectId) {
  const fields = ['type', 'deploymentId', 'manifestSha256', 'bindingSha256', 'expectedBinding', 'description'];
  const bindingFields = ['schemaVersion', 'mode', 'projectId', 'deploymentId', 'targetRoot', 'manifestPath',
    'manifestSha256', 'rowsPointer', 'pathKey', 'bytesKey', 'sha256Key', 'stripPrefix'];
  const binding = criterion.expectedBinding;
  if (Object.keys(criterion).length !== fields.length || !fields.every(key => Object.hasOwn(criterion, key)) ||
      typeof criterion.deploymentId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(criterion.deploymentId) ||
      typeof criterion.description !== 'string' || criterion.description.length === 0 ||
      typeof criterion.manifestSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(criterion.manifestSha256) ||
      typeof criterion.bindingSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(criterion.bindingSha256) ||
      !binding || typeof binding !== 'object' || Array.isArray(binding) ||
      Object.keys(binding).length !== bindingFields.length ||
      !bindingFields.every(key => Object.hasOwn(binding, key) &&
        (key === 'schemaVersion' || typeof binding[key] === 'string')) ||
      binding.schemaVersion !== 1 || binding.mode !== 'installed-manifest' ||
      binding.projectId !== projectId || binding.deploymentId !== criterion.deploymentId ||
      binding.manifestSha256 !== criterion.manifestSha256 ||
      Buffer.byteLength(JSON.stringify(binding)) > 16384) return null;
  // Public bindings are flat scalar records; their existing deployment hash uses
  // this same lexical key order. No additional hash is stored.
  if (createHash('sha256').update(canonicalJSON(binding)).digest('hex') !== criterion.bindingSha256) return null;
  return { expectedBinding: copy(binding), manifestSha256: criterion.manifestSha256,
    bindingSha256: criterion.bindingSha256 };
}

/**
 * One in-process SQLite authority for tasks, immutable request receipts and events.
 * Node owns policy; one transaction guards and persists each mutation.
 * The filesystem owner is trusted. Actor strings are provenance, not login.
 * Hooks are trusted, synchronous adapters. `now` is for unit fixtures only;
 * production uses the host clock and never a timestamp supplied in a command.
 */
export function openStore(options = {}) {
  return createStore(options);
}

/** Read one existing authority without initialization or a mutable store handle. */
export function readTaskInventory(options = {}, page = {}, { metadataOnly = false, all = false } = {}) {
  if (typeof metadataOnly !== 'boolean') fail('INVALID_INPUT', 'metadataOnly must be a boolean.');
  const normalized = normalizeSqliteInventoryPage(page);
  if (typeof all !== 'boolean' || (all && (!metadataOnly || normalized.offset !== 0 || page.limit !== undefined))) {
    fail('INVALID_INPUT', 'A complete inventory requires metadata only and no pagination.');
  }
  // Keep the normal 1..100 admission rule for pages. Read the export in one transaction.
  if (all) normalized.all = true;
  return createStore(options, metadataOnly ? 'inventory-metadata' : 'inventory').readInventory(normalized);
}

/** Read a whole task, its metadata or one content section without initialization. */
export function readTaskSnapshot(options = {}, taskId, { section = 'full' } = {}) {
  if (!['full', 'metadata', 'text', 'acceptance'].includes(section)) fail('INVALID_INPUT', 'Invalid task section.');
  const id = text(taskId, 'taskId', 200);
  return createStore(options, 'task').getTask(id, section);
}

/** Read whole comment or earlier-run records from one existing task snapshot. */
export function readTaskHistoryPage(options = {}, taskId, kind, page = {}) {
  const normalized = normalizeTaskHistoryPage(taskId, kind, page, { error: fail });
  return createStore(options, 'history').readHistory(taskId, kind, normalized);
}

/** Read role candidates and their coverage from one existing authority snapshot. */
export function readRoleContext(options, roleIds, filters = {}) {
  return createStore(options, 'roles').getRoleContext(roleIds, filters);
}

/** Read the effective stored role policy without initializing or activating it. */
export function readRolePolicy(options = {}, query = {}) {
  const normalized = rolePolicyQuery(query);
  return createStore(options, 'policy').getRolePolicy(normalized);
}

function rolePolicyQuery(query) {
  if (!query || typeof query !== 'object' || Array.isArray(query) ||
      Object.keys(query).some(key => key !== 'roleIds')) {
    fail('INVALID_INPUT', 'Role policy reads accept only an optional roleIds selection.');
  }
  return query.roleIds === undefined ? {} : { roleIds: selectedRoleIds(query.roleIds) };
}

function selectedRoleIds(value) {
  // Make holes explicit so every position is checked before any catalogue read.
  const ids = Array.isArray(value) && value.length <= 1000 ? [...value] : null;
  if (!ids || !ids.every(isRoleId) || new Set(ids).size !== ids.length) {
    fail('INVALID_INPUT', 'roleIds must contain at most 1000 distinct valid role IDs.');
  }
  return ids;
}

function createStore(options = {}, snapshotOnly = false) {
  // Observe the discriminator before destructuring can touch task/helper options.
  if (options?.kind === 'source-only') fail('SOURCE_ONLY_OPERATION_REFUSED',
    'The selected source-only profile supports source operations and diagnostics only.');
  const restoreWaiting = options.personDecision === true && options.restoreWaiting === true;
  const { dbPath, projectId, adapter = 'sqlite', now = Date.now, leaseMs = 3600000,
    authorize, verifyEvidence, verifyInspection, verifyLaunch, inspectReviewEvidence, rolePolicies, initialize = false,
    operationContext, deadlineMs, readOnly = false, rolePolicyAuthority = {}, projectOwnerBootstrap, cleanupDetails, writeAdmission } = options;
  text(projectId, 'projectId', 200);
  if (adapter !== 'sqlite') fail('MIGRATION_REQUIRED', 'Import the existing coordination data into a SQLite authority before using this profile.');
  if (typeof dbPath !== 'string' || !isAbsolute(dbPath)) {
    fail('INVALID_INPUT', 'dbPath must be an absolute SQLite database file path.');
  }
  if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) fail('INVALID_INPUT', 'leaseMs must be a positive safe integer.');
  if (typeof initialize !== 'boolean') fail('INVALID_INPUT', 'initialize must be a boolean.');
  if (typeof readOnly !== 'boolean') fail('INVALID_INPUT', 'readOnly must be a boolean.');
  if (typeof now !== 'function') fail('INVALID_INPUT', 'now must be a function.');
  for (const [name, hook] of Object.entries({ authorize, verifyEvidence, verifyInspection, verifyLaunch, inspectReviewEvidence, cleanupDetails })) {
    if (hook !== undefined && typeof hook !== 'function') fail('INVALID_INPUT', `${name} must be a function.`);
  }
  if (!rolePolicyAuthority || typeof rolePolicyAuthority !== 'object' || Array.isArray(rolePolicyAuthority) ||
      Object.keys(rolePolicyAuthority).some(key => !['roleIds', 'bootstrapCoordinatorSessionUuids', 'initializationAuthorized'].includes(key))) {
    fail('INVALID_INPUT', 'rolePolicyAuthority must contain trusted authority role IDs and legacy bootstrap fields only.');
  }
  const bootstrapIds = rolePolicyAuthority.bootstrapCoordinatorSessionUuids ?? [];
  if (!Array.isArray(bootstrapIds) || bootstrapIds.length > 256 ||
      !bootstrapIds.every(id => typeof id === 'string' && UUID.test(id)) ||
      new Set(bootstrapIds.map(id => id.toLowerCase())).size !== bootstrapIds.length ||
      (rolePolicyAuthority.initializationAuthorized !== undefined &&
        typeof rolePolicyAuthority.initializationAuthorized !== 'boolean')) {
    fail('INVALID_INPUT', 'Role policy bootstrap grants require distinct UUIDs and an optional initialization boolean.');
  }
  const authorityRoleIds = rolePolicyAuthority.roleIds ?? [];
  if (!Array.isArray(authorityRoleIds) || authorityRoleIds.length > 256 ||
      !authorityRoleIds.every(isRoleId) || new Set(authorityRoleIds).size !== authorityRoleIds.length) {
    fail('INVALID_INPUT', 'Authority roleIds must contain at most 256 distinct valid role IDs.');
  }
  // Legacy bootstrap fields remain readable input, but never grant fresh power.
  const policyAuthority = { projectId, roleIds: [...authorityRoleIds] };
  // Supplied only by the selected trusted setup composition, never tool operands.
  const ownerBootstrap = projectOwnerBootstrap === undefined ? undefined
    : JSON.parse(canonicalJSON(projectOwnerBootstrap));
  const reviewRoles = manualReviewerRoles(options.manualReviewerRoleIds);
  const roleCapacities = new Map();
  const roleRanking = new Map();
  const roleLeases = new Map();
  const roleResources = new Map();
  if (rolePolicies !== undefined) {
    if (!rolePolicies || typeof rolePolicies !== 'object' || Array.isArray(rolePolicies)) {
      fail('INVALID_INPUT', 'rolePolicies must be a role-to-policy object.');
    }
    for (const [role, policy] of Object.entries(rolePolicies)) {
      text(role, 'rolePolicies role', 200);
      if (!policy || typeof policy !== 'object' || Array.isArray(policy) ||
          !(policy.capacity === null || (Number.isSafeInteger(policy.capacity) && policy.capacity > 0))) {
        fail('INVALID_INPUT', 'Each role policy requires a positive integer or null capacity.');
      }
      const scope = policy.scope === undefined ? 'project' : policy.scope;
      const resource = policy.resource == null ? null : policy.resource;
      if (!['project', 'resource'].includes(scope) ||
          (resource !== null && (typeof resource !== 'string' || !RESOURCE_ID.test(resource))) ||
          (scope === 'resource') !== (resource !== null)) {
        fail('INVALID_INPUT', 'Resource-scoped role policies require a resource; project-scoped policies omit it.');
      }
      if (scope === 'resource') roleResources.set(role, resource);
      const ranking = { criticality: policy.criticality === undefined ? 'normal' : policy.criticality };
      if (typeof ranking.criticality !== 'string' || !Number.isInteger(roleRank(ranking))) {
        fail('INVALID_INPUT', 'Role policy criticality must be critical, high, normal or low.');
      }
      if (policy.leaseMs !== undefined) {
        if (!Number.isSafeInteger(policy.leaseMs) || policy.leaseMs <= 0)
          fail('INVALID_INPUT', 'Role policy leaseMs must be a positive safe integer.');
        roleLeases.set(role, policy.leaseMs);
      }
      roleCapacities.set(role, policy.capacity);
      roleRanking.set(role, ranking);
    }
  }
  const serverNow = () => {
    const t = now();
    if (!Number.isSafeInteger(t) || t < 0 || t > 8_640_000_000_000_000) {
      fail('CLOCK_ERROR', 'The store clock returned an invalid timestamp.');
    }
    return t;
  };
  const bridge = createSqliteClient({ dbPath, projectId, error: fail, now,
    readOnly: readOnly || snapshotOnly !== false, cleanupDetails, writeAdmission });
  let activeOperationContext = null;
  function inOperation(work) {
    if (activeOperationContext) return work();
    // A supplied context belongs to the whole caller operation. A bare Store
    // handle can serve many operations, each with its own captured duration.
    activeOperationContext = createExecutionContext({ operationContext, deadlineMs });
    try { return work(); } finally { activeOperationContext = null; }
  }
  function sqliteCall(operation, input = {}, callOptions = {}) {
    return bridge.call(operation, input, { ...callOptions, operationContext: activeOperationContext });
  }
  function finishRead(work) {
    let primary, result;
    try { result = inOperation(work); return result; }
    catch (cause) { primary = cause; throw cause; }
    finally {
      try { bridge.close(); }
      catch (cleanupError) {
        if (primary) primary.cleanupError = cleanupError;
        else {
          // Keep the completed read while leaving the sole cleanup failure visible.
          try { cleanupError.result = result; } catch {}
          throw cleanupError;
        }
      }
    }
  }
  try {
    if (!snapshotOnly) inOperation(() => initialize
      ? sqliteCall('init')
      : bridge.readTransaction(() => undefined, { operationContext: activeOperationContext }));
  }
  catch (cause) { try { bridge.close(); } catch (cleanupError) { cause.cleanupError = cleanupError; } throw cause; }
  let closed = false, activeView = null, hookCache = null;

  function assertOpen() {
    if (closed) fail('STORE_CLOSED', 'This store handle has been closed.');
  }

  function snapshot(requestId, fullTaskIds = [], fullPolicy = true, metadataTaskId) {
    assertOpen();
    const data = sqliteCall('snapshot', { projection: fullPolicy ? 'policy' : 'selected', fullTaskIds,
      ...(metadataTaskId === undefined ? {} : { metadataTaskId }),
      ...(requestId ? { requestId } : {}) });
    const token = value => typeof value === 'string' && /^-?\d+$/.test(value);
    if (!Array.isArray(data.tasks) || !Array.isArray(data.resources) || !data.ledger
      || !Number.isSafeInteger(data.ledger.seq) || data.ledger.seq < 0 || !token(data.ledger.nativeRevision)) {
      fail('HELPER_PROTOCOL', 'The storage adapter returned an invalid state snapshot.');
    }
    const tasks = new Map(), resources = new Map();
    for (const entry of data.tasks) {
      if (!entry || !token(entry.nativeRevision) || !entry.task || typeof entry.task.id !== 'string'
        || entry.task.projectId !== projectId || !Number.isSafeInteger(entry.task.revision) || entry.task.revision < 1
        || tasks.has(entry.task.id)) fail('HELPER_PROTOCOL', 'The storage adapter returned an invalid task projection.');
      tasks.set(entry.task.id, entry);
    }
    for (const entry of data.resources) {
      if (!entry || !token(entry.nativeRevision) || typeof entry.resourceId !== 'string' || !entry.record
        || entry.record.resourceId !== entry.resourceId || resources.has(entry.resourceId)) {
        fail('HELPER_PROTOCOL', 'The storage adapter returned an invalid resource projection.');
      }
      resources.set(entry.resourceId, entry);
    }
    if (!data.rolePolicy || data.rolePolicy.projectId !== projectId || !Array.isArray(data.rolePolicy.roles)) {
      fail('HELPER_PROTOCOL', 'The storage adapter returned an invalid role-policy snapshot.');
    }
    normalizeRolePolicyHeader(data.rolePolicy.header, { projectId });
    return { tasks, resources, ledger: data.ledger, rolePolicy: data.rolePolicy, readGuards: new Map(),
      roleDefinitions: new Map(), roleDefinitionsComplete: false, roleTaskSelections: new Map(),
      resourceObservations: new Set(), resourceTaskSelections: new Map(),
      fullTaskIds: new Set(fullTaskIds), fullPolicy,
      ...(requestId ? { requestEvidence: validateRequestEvidence(requestId, data.requestEvidence) } : {}) };
  }

  if (snapshotOnly === 'inventory' || snapshotOnly === 'inventory-metadata') return { readInventory(page) {
    const query = snapshotOnly === 'inventory-metadata' ? { ...page, metadataOnly: true } : page;
    return finishRead(() => projectSqliteInventory(sqliteCall('inventory', query),
      { projectId, authorityPath: dbPath }, page, [...STATES, 'cancelled']));
  } };
  if (snapshotOnly === 'history') return { readHistory(taskId, kind, page) {
    return finishRead(() => sqliteCall('taskHistory', { taskId, kind, page }));
  } };
  if (snapshotOnly === 'roles') return { getRoleContext(...args) {
    return finishRead(() => getRoleContext(...args));
  } };
  if (snapshotOnly === 'policy') return { getRolePolicy(query) {
    return finishRead(() => getRolePolicy(query));
  } };
  if (snapshotOnly === 'task') return { getTask(id, section) {
    const read = () => {
      if (section === 'full') return readTask(id);
      const task = section === 'acceptance' ? sqliteCall('taskAcceptance', { taskId: id }).task
        : snapshot(undefined, [], false, id).tasks.get(id)?.task;
      if (!task) fail('TASK_NOT_FOUND', 'Task not found.', { taskId: id });
      const result = copy(task);
      if (section === 'metadata') {
        const incoming = notice(addresses(sqliteCall('handoffs')).get(id), id, task.assignment?.id);
        if (incoming) result.addressed = incoming;
        const directives = taskNotice(sqliteCall('directives'), options.directiveActor, result);
        if (directives) result.directives = directives;
      }
      return result;
    };
    return finishRead(() => section === 'metadata'
      ? bridge.readTransaction(read, { operationContext: activeOperationContext }) : read());
  } };

  function getRolePolicy(query = {}) {
    assertOpen();
    const normalized = rolePolicyQuery(query);
    const policy = sqliteCall('getRolePolicy', normalized);
    if (!policy || policy.projectId !== projectId || !Array.isArray(policy.roles) ||
        policy.roles.some(role => !role || !isRoleId(role.id)) ||
        new Set(policy.roles.map(role => role.id)).size !== policy.roles.length ||
        (normalized.roleIds && policy.roles.some(role => !normalized.roleIds.includes(role.id)))) {
      fail('HELPER_PROTOCOL', 'The storage adapter returned an invalid role-policy selection.');
    }
    normalizeRolePolicyHeader(policy.header, { projectId });
    return copy(policy);
  }

  function completeRolePolicyInView() {
    if (!activeView.roleDefinitionsComplete) {
      const header = activeView.rolePolicy.header;
      // Complete discovery shares the task snapshot's existing read transaction.
      // Unknown and known-empty snapshots already contain every possible row.
      const policy = header === null || header.roleCount === 0 ? activeView.rolePolicy : getRolePolicy();
      assertRolePolicyRevision(policy.header, header?.revision ?? null, { projectId });
      activeView.rolePolicy = policy;
      activeView.roleDefinitions = new Map(policy.roles.map(role => [role.id, role]));
      activeView.roleDefinitionsComplete = true;
    }
    return activeView.rolePolicy;
  }

  function currentRoleDefinition(roleId) {
    if (roleId === null || activeView.rolePolicy.header === null) return null;
    if (!activeView.roleDefinitionsComplete && !activeView.roleDefinitions.has(roleId)) {
      const selected = getRolePolicy({ roleIds: [roleId] });
      assertRolePolicyRevision(selected.header, activeView.rolePolicy.header.revision, { projectId });
      activeView.roleDefinitions.set(roleId, selected.roles[0] ?? null);
    }
    return activeView.roleDefinitions.get(roleId) ?? null;
  }

  function effectiveRoleRanking(roleId) {
    return activeView.rolePolicy.header === null ? roleRanking.get(roleId) : currentRoleDefinition(roleId);
  }

  function missingProfileRole(roleId) {
    return roleCapacities.size > 0 && !roleCapacities.has(roleId);
  }

  function configuredTaskRole(value) {
    const roleId = taskRoleId(value);
    if (activeView.rolePolicy.header !== null) {
      if (currentRoleDefinition(roleId) === null) {
        fail('ROLE_NOT_CONFIGURED', "The task's role is not in the current project registry.", { field: 'role' });
      }
    } else if (missingProfileRole(roleId)) {
      fail('ROLE_NOT_FOUND', "The task's role is not in the project registry.", { field: 'role' });
    }
    return roleId;
  }

  function roleTaskRows(roleId, excludeTaskId) {
    const query = { roleId, ...(excludeTaskId === undefined ? {} : { excludeTaskId }) };
    const key = canonicalJSON(query);
    if (activeView.roleTaskSelections.has(key)) return activeView.roleTaskSelections.get(key);
    const selected = activeView.fullPolicy && typeof bridge.fullViewRoleTasks === 'function'
      ? bridge.fullViewRoleTasks(query, activeView.roleTaskView ??= {})
      : sqliteCall('roleTasks', query);
    if (!selected || !Array.isArray(selected.tasks) ||
        selected.ledger?.seq !== activeView.ledger.seq ||
        selected.ledger?.nativeRevision !== activeView.ledger.nativeRevision) {
      fail('HELPER_PROTOCOL', 'Role metadata must belong to the original Store read view.');
    }
    const ids = new Set();
    for (const entry of selected.tasks) {
      requireExecutionBudget(activeOperationContext);
      if (!entry || typeof entry.nativeRevision !== 'string' || !/^-?\d+$/.test(entry.nativeRevision) ||
          !entry.task || typeof entry.task.id !== 'string' || entry.task.id === excludeTaskId ||
          entry.task.projectId !== projectId || entry.task.role !== roleId ||
          !Number.isSafeInteger(entry.task.revision) || entry.task.revision < 1 || ids.has(entry.task.id)) {
        fail('HELPER_PROTOCOL', 'The selected role returned invalid task metadata.');
      }
      ids.add(entry.task.id);
      const prior = activeView.tasks.get(entry.task.id);
      if (prior && prior.nativeRevision !== entry.nativeRevision) {
        fail('HELPER_PROTOCOL', 'Role metadata disagrees with an already observed task.');
      }
      if (!activeView.fullTaskIds.has(entry.task.id)) activeView.tasks.set(entry.task.id, entry);
    }
    activeView.roleTaskSelections.set(key, selected.tasks);
    return selected.tasks;
  }

  function resourceTaskRows(resourceId) {
    if (activeView.fullPolicy) return activeView.tasks.values();
    if (activeView.resourceTaskSelections.has(resourceId)) {
      return activeView.resourceTaskSelections.get(resourceId);
    }
    const selected = sqliteCall('resourceView', { resourceId });
    if (!selected || !Array.isArray(selected.tasks) || !Object.hasOwn(selected, 'resource')
      || selected.ledger?.seq !== activeView.ledger.seq
      || selected.ledger?.nativeRevision !== activeView.ledger.nativeRevision) {
      fail('HELPER_PROTOCOL', 'Resource metadata must belong to the original Store read view.');
    }
    const resource = selected.resource;
    if (resource !== null && (!resource || typeof resource.nativeRevision !== 'string'
      || !/^-?\d+$/.test(resource.nativeRevision) || resource.resourceId !== resourceId
      || !resource.record || resource.record.resourceId !== resourceId)) {
      fail('HELPER_PROTOCOL', 'The selected resource returned an invalid resource projection.');
    }
    const priorResource = activeView.resources.get(resourceId);
    if (priorResource && priorResource.nativeRevision !== resource?.nativeRevision) {
      fail('HELPER_PROTOCOL', 'Resource metadata disagrees with an already observed resource.');
    }
    const ids = new Set();
    for (const entry of selected.tasks) {
      requireExecutionBudget(activeOperationContext);
      if (!entry || typeof entry.nativeRevision !== 'string' || !/^-?\d+$/.test(entry.nativeRevision)
        || !entry.task || typeof entry.task.id !== 'string'
        || entry.task.projectId !== projectId || entry.task.resource !== resourceId
        || !Number.isSafeInteger(entry.task.revision) || entry.task.revision < 1 || ids.has(entry.task.id)) {
        fail('HELPER_PROTOCOL', 'The selected resource returned invalid task metadata.');
      }
      ids.add(entry.task.id);
      const prior = activeView.tasks.get(entry.task.id);
      if (prior && prior.nativeRevision !== entry.nativeRevision) {
        fail('HELPER_PROTOCOL', 'Resource metadata disagrees with an already observed task.');
      }
      if (!activeView.fullTaskIds.has(entry.task.id)) activeView.tasks.set(entry.task.id, entry);
    }
    if (resource !== null) activeView.resources.set(resourceId, resource);
    // Cache an empty cohort/absent row too. The resource's null CAS remains
    // explicit in resourceChange; this selection is not a role collection.
    activeView.resourceTaskSelections.set(resourceId, selected.tasks);
    return selected.tasks;
  }

  function rolePolicyAuthorityObservation(actor, observedAt) {
    for (const roleId of policyAuthority.roleIds) {
      const role = currentRoleDefinition(roleId);
      if (activeView.rolePolicy.header !== null && role === null) continue;
      for (const entry of roleTaskRows(roleId)) {
        requireExecutionBudget(activeOperationContext);
        const authority = { ...policyAuthority, authorized: true, task: entry.task, now: observedAt, role };
        let witness;
        try {
          witness = assertRolePolicyUpdateAuthority(activeView.rolePolicy.header, { projectId, actor }, authority);
        } catch (error) {
          if (error?.code === 'NOT_AUTHORIZED') continue;
          throw error;
        }
        // The generation and lease belong to this exact durable task preimage.
        readTask(entry.task.id, false);
        return { authority, witness };
      }
    }
    fail('NOT_AUTHORIZED', 'Fresh role administration requires an actual live assignment in a configured authority role.');
  }

  function withView(work, requestId, fullTaskIds = [], fullPolicy = true) {
    assertOpen();
    if (activeView) return work();
    // Selected cards and any later policy expansion share this transaction.
    // External hooks never run under the initial writer lock.
    return bridge.readTransaction(() => {
      activeView = snapshot(requestId, fullTaskIds, fullPolicy);
      try { return work(); } finally { activeView = null; }
    }, { operationContext: activeOperationContext });
  }

  function ensurePolicyView() {
    if (activeView.fullPolicy) return;
    const policy = snapshot();
    // Keep complete cards and all guards already observed in this transaction.
    for (const id of activeView.fullTaskIds) {
      const entry = activeView.tasks.get(id);
      if (entry) policy.tasks.set(id, entry);
    }
    activeView.tasks = policy.tasks;
    activeView.resources = policy.resources;
    activeView.fullPolicy = true;
  }

  function taskEntry(id) {
    let entry = activeView.tasks.get(id);
    if (!entry && !activeView.fullPolicy) {
      // A miss needs only metadata; readTask hydrates explicit detail demands.
      entry = snapshot(undefined, [], false, id).tasks.get(id);
      if (entry) activeView.tasks.set(id, entry);
    }
    return entry;
  }

  function readTask(id, details = true) {
    assertOpen();
    text(id, 'taskId', 200);
    if (!activeView) {
      const { task } = sqliteCall('getTask', { taskId: id });
      if (!task) fail('TASK_NOT_FOUND', 'Task not found.', { taskId: id });
      return copy(task);
    }
    const entry = taskEntry(id);
    // A caught absence is an observation too; the engine already fences null.
    activeView.readGuards.set(id, entry?.nativeRevision ?? null);
    if (!entry) fail('TASK_NOT_FOUND', 'Task not found.', { taskId: id });
    if (details && !activeView.fullTaskIds.has(id)) {
      const [full] = sqliteCall('getTasks', { taskIds: [id] }).tasks;
      if (!full?.task || full.nativeRevision !== entry.nativeRevision
        || full.task.id !== id || full.task.projectId !== projectId
        || full.task.revision !== entry.task.revision) {
        fail('HELPER_PROTOCOL', 'The selected task does not match its policy snapshot.');
      }
      entry.task = full.task;
      activeView.fullTaskIds.add(id);
    }
    return copy(entry.task);
  }

  function validateRequestEvidence(requestId, evidence) {
    const invalid = () => fail('HELPER_PROTOCOL', 'The storage adapter returned invalid request evidence.');
    if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence) ||
        typeof evidence.journalChecked !== 'boolean' ||
        !Object.hasOwn(evidence, 'receipt') || !Object.hasOwn(evidence, 'committed') ||
        (evidence.receipt !== null && evidence.committed !== null)) invalid();
    const receipt = evidence.receipt, committed = evidence.committed;
    const fingerprint = receipt?.result ?? committed;
    if (fingerprint !== null && (!fingerprint || fingerprint.requestId !== requestId ||
        !/^[a-f0-9]{64}$/.test(fingerprint.digest ?? '') ||
        fingerprint.projectId !== projectId || typeof fingerprint.operation !== 'string' ||
        !fingerprint.target || !['task', 'role_policy'].includes(fingerprint.target.kind) ||
        typeof fingerprint.target.id !== 'string')) invalid();
    if (receipt !== null && (!receipt || receipt.requestId !== requestId ||
        Object.hasOwn(receipt, 'request') || !receipt.result ||
        receipt.digest !== receipt.result.digest || receipt.operation !== receipt.result.operation ||
        receipt.at !== receipt.result.at || receipt.expiresAt !== receipt.result.expiresAt ||
        !receipt.result.result || Object.hasOwn(receipt.result, 'task') ||
        Object.hasOwn(receipt.result, 'request'))) invalid();
    if (committed !== null && (!evidence.journalChecked ||
        !['event', 'expired_receipt'].includes(committed.source))) invalid();
    return copy(evidence);
  }

  function requestEvidence(requestId, { reconcile = false, retainedWriter = false, expectedDigest } = {}) {
    assertOpen();
    // Expired-budget observation follows view/writer cleanup; it cannot admit a write.
    const allowExpiredReceipt = !activeView && !hookCache?.writerActive && !retainedWriter &&
      (reconcile || remainingExecutionMs(activeOperationContext) === 0);
    const evidence = sqliteCall('getRequest', { requestId: text(requestId, 'requestId', 200),
      ...(expectedDigest === undefined ? {} : { expectedDigest }) }, { allowExpiredReceipt });
    return validateRequestEvidence(requestId, evidence);
  }

  function alreadyCommitted(requestId, committed) {
    let currentRevision = null, currentRevisionError;
    try {
      if (committed.target.kind === 'task') {
        currentRevision = activeView ? readTask(committed.target.id, false).revision
          : snapshot(undefined, [], false, committed.target.id).tasks.get(committed.target.id)?.task.revision ?? null;
      } else currentRevision = getRolePolicy({ roleIds: [] }).header?.revision ?? null;
    } catch (cause) {
      // A display/budget failure cannot erase authoritative evidence of completion.
      currentRevisionError = { code: cause?.code ?? null, message: cause?.message ?? null };
    }
    fail('ALREADY_COMMITTED', 'The original request is committed; its historical receipt has expired.',
      { requestId, committed: copy(committed), currentRevision, replayed: false,
        effect: 'committed', retryable: false, ...(currentRevisionError ? { currentRevisionError } : {}) });
  }

  function previousEvidenceResult(requestId, digest, evidence) {
    const fingerprint = evidence.receipt?.result ?? evidence.committed;
    if (fingerprint && fingerprint.digest !== digest) {
      fail('REQUEST_ID_CONFLICT', 'This request ID was already committed with different input.');
    }
    if (evidence.committed) alreadyCommitted(requestId, evidence.committed);
    return evidence.receipt?.result ?? null;
  }

  function requestReceipt(requestId, options) {
    const evidence = requestEvidence(requestId, options);
    if (evidence.committed) alreadyCommitted(requestId, evidence.committed);
    return evidence.receipt;
  }

  function previousResult(requestId, digest, receiptContext) {
    const evidence = requestEvidence(requestId, { ...receiptContext, expectedDigest: digest });
    return previousEvidenceResult(requestId, digest, evidence);
  }

  function observeCollectionResult(value) {
    // Only reads made by the original external hook constrain its cached answer.
    if (hookCache?.observing) hookCache.collectionObserved = true;
    return value;
  }

  function hookResult(hook, argument, ownerAuthorization) {
    if (!hook) return undefined;
    const observedInput = copy(argument);
    const administrative = bindProjectOwnerAdministrativeContext(observedInput, ownerAuthorization);
    const key = hookCache ? canonicalJSON(administrative
      ? { argument: observedInput, projectOwner: ownerAuthorization.audit } : observedInput) : null;
    const prior = hookCache?.values.get(hook);
    if (prior?.has(key)) {
      const value = prior.get(key);
      return value === undefined ? undefined : copy(value);
    }
    if (hookCache?.retrying || hookCache?.writerActive) fail('STORE_BUSY', 'Concurrent changes require a fresh external observation.');
    requireExecutionBudget(activeOperationContext);
    const previousObserving = hookCache?.observing;
    if (hookCache) hookCache.observing = true;
    try {
      const result = hook(observedInput);
      if (result && typeof result.then === 'function') fail('ASYNC_HOOK', 'Store hooks must be synchronous.');
      if (hookCache) {
        const values = prior ?? new Map();
        values.set(key, result === undefined ? undefined : copy(result));
        hookCache.values.set(hook, values);
      }
      return result;
    } finally {
      clearProjectOwnerAdministrativeContext(observedInput);
      if (hookCache) hookCache.observing = previousObserving;
    }
  }

  const reviewRole = roleId => activeView.rolePolicy.header !== null ? currentRoleDefinition(roleId)
    : roleCapacities.has(roleId) ? { id: roleId, scope: roleResources.has(roleId) ? 'resource' : 'project',
      resource: roleResources.get(roleId) } : null;

  function requireReviewerSeat(target, actor, consuming = false) {
    const id = holderSessionUuid(target.assignment?.holder);
    if (!id || id === actor.sessionUuid.toLowerCase()) {
      fail('NOT_AUTHORIZED', id
        ? 'The task holder cannot review it. Ask another session with a live assignment in a reviewer role.'
        : 'A role-based review requires a task with a known holder. Have its author claim it first.');
    }
    const now = serverNow();
    for (const roleId of reviewRoles) {
      const role = reviewRole(roleId);
      if (!role) continue;
      for (const { task } of roleTaskRows(roleId)) {
        const seat = liveReviewerSeat(task, role, now);
        if (!seat || seat.sessionUuid !== actor.sessionUuid.toLowerCase()) continue;
        // Pin both the seat row and its expiry through the actual SQLite commit.
        readTask(task.id, false);
        activeView.reviewerSeat = liveBasis(role, task, seat, options.retainReviewerDecision);
        return;
      }
    }
    fail('NOT_AUTHORIZED', consuming
      ? 'The reviewer no longer holds a live reviewer assignment. Request a fresh review before finishing.'
      : 'Review needs your own live assignment in a reviewer role. Claim a task in a role listed in acceptance.manualReviewerRoleIds, then repeat the review.');
  }

  function allowed(action, task, input, actor, explicit = false, ownerAuthorization) {
    if (action === 'technical_review' && options.retainReviewerDecision)
      assertSeparate(holderSessionUuid(task.assignment?.holder), actor);
    if (action === 'technical_review' && reviewRoles && !activeView.proof)
      requireReviewerSeat(task, actor, input?.consumeReviewRef !== undefined);
    const answer = hookResult(authorize, { action, task, input, actor, projectId,
      ...(activeView.reviewerSeat && { reviewerSeat: activeView.reviewerSeat }) }, ownerAuthorization);
    if (answer === false || (explicit && answer !== true)) fail('NOT_AUTHORIZED', action === 'technical_review' && !reviewRoles
      ? 'The project profile does not admit this reviewer. The administrator can list reviewer roles in acceptance.manualReviewerRoleIds.'
      : 'The project profile did not authorize this action.', { action });
  }

  function observedAssignment(task, context, requireAssigned = false, endsAssignment = false) {
    const generation = context.assignmentGeneration;
    if (!Number.isSafeInteger(generation) || generation < 0) {
      fail('INVALID_INPUT', 'context.assignmentGeneration must be the observed nonnegative safe integer.', { field: 'assignmentGeneration' });
    }
    const assignment = task.assignment;
    // Only an unassigned task can match a null observation. An imported
    // assignment with no ID is still retained, not proof of an empty slot.
    // It has no other name, though: an explicitly authorized operation that
    // ends it (takeover, cancel, reopen) may address it by its generation alone.
    const unnamed = endsAssignment && assignment != null && assignment.id == null &&
      context.assignmentId === null;
    if (task.assignmentGeneration !== generation ||
        (assignment === null ? context.assignmentId !== null || requireAssigned :
          !assignment || assignment.generation !== generation ||
          (!unnamed && (context.assignmentId === null || assignment.id !== context.assignmentId)))) {
      fail('STALE_ASSIGNMENT', 'The observed assignment ID and generation must match the task ownership.');
    }
    return assignment;
  }

  function held(task, context, t) {
    if (task.state === 'cancelled') fail('TASK_FINALIZED', 'A cancelled task cannot perform holder actions.');
    const a = observedAssignment(task, context, true);
    if (holderSessionUuid(a.holder) !== context.actor.sessionUuid) {
      fail('STALE_ASSIGNMENT', 'The current session must match the observed task holder.');
    }
    const expiresAt = assignmentExpiryMs(a);
    if (!Number.isFinite(expiresAt)) fail('ASSIGNMENT_EXPIRY_UNKNOWN', 'The retained assignment has no valid expiry; fresh holder actions require a known live lease.');
    if (expiresAt <= t) fail('ASSIGNMENT_EXPIRED', 'The assignment has expired according to the store clock.');
  }

  function observedRenewalNumber(task, expectedRenewalNumber) {
    if (!Number.isSafeInteger(expectedRenewalNumber) || expectedRenewalNumber < 0) {
      fail('INVALID_INPUT', 'context.expectedRenewalNumber must be the originally observed nonnegative safe integer.',
        { field: 'expectedRenewalNumber' });
    }
    const actualRenewalNumber = task.assignment?.renewalNumber;
    if (!Number.isSafeInteger(actualRenewalNumber) || actualRenewalNumber < 0) {
      fail('RENEWAL_NUMBER_UNKNOWN', 'The retained assignment has no valid renewal number; preserve it for explicit migration.');
    }
    if (actualRenewalNumber !== expectedRenewalNumber) {
      fail('RENEWAL_CONFLICT', renewalMessage(expectedRenewalNumber, actualRenewalNumber),
        { expectedRenewalNumber, actualRenewalNumber,
          ...(hookCache?.priorDispatch === 'none'
            ? { effect: 'absent', currentAttemptEffect: 'absent', retryable: false } : {}) });
    }
    if (actualRenewalNumber === Number.MAX_SAFE_INTEGER) {
      fail('RENEWAL_NUMBER_EXHAUSTED', 'The renewal number exceeded the safe range.');
    }
    return actualRenewalNumber;
  }

  function activeTask(task) {
    if (['completed', 'cancelled', 'awaiting_author'].includes(task.state)) {
      fail('TASK_FINALIZED', 'A terminal or author-wait task cannot be reassigned, parked or resumed through this interface.');
    }
  }

  function roleAvailability(task, holder, t) {
    const header = activeView.rolePolicy.header, durable = header !== null;
    const role = durable ? currentRoleDefinition(task.role) : null;
    if (durable && (task.role === null || role === null)) {
      return rolePolicyAdmission({ projectId, header, roleId: task.role, role });
    }
    const capacity = durable ? role.capacity : roleCapacities.get(task.role);
    if (!durable && roleResources.has(task.role) && task.resource !== roleResources.get(task.role)) return {
      available: false, role: task.role, capacity, coverage: 'complete', reason: 'ROLE_RESOURCE_MISMATCH',
    };
    if (!durable && (capacity === undefined || capacity === null)) return { available: true };
    const holderId = holderSessionUuid(holder), holders = new Set();
    let complete = true;
    for (const value of roleTaskRows(task.role, task.id)) {
      const other = readTask(value.task.id, false);
      if (!STATES.has(other.state)) { complete = false; break; }
      if (!['open', 'in_progress', 'waiting', 'blocked'].includes(other.state)) continue;
      const assignment = roleAssignmentState(other, t);
      if (assignment.state === 'unknown') { complete = false; break; }
      if (durable && role.scope === 'resource' && other.resource !== role.resource
        && (assignment.state === 'live' ? assignment.sessionUuid !== holderId : other.run !== null)) {
        complete = false;
        break;
      }
      if (assignment.state === 'live') holders.add(assignment.sessionUuid);
    }
    const occupied = holders.size, holderPresent = holderId !== null && holders.has(holderId);
    if (durable) return rolePolicyAdmission({
      projectId, header, roleId: task.role, role, resourceId: task.resource,
      occupancy: { complete, occupied, holderPresent },
    });
    if (!complete) return {
      available: false, role: task.role, capacity, occupied: null, availableSlots: null,
      coverage: 'unknown', reason: 'ROLE_OCCUPANCY_UNKNOWN',
    };
    if (holder) holders.add(holderId);
    const required = holders.size + (holder ? 0 : 1);
    return { available: required <= capacity, role: task.role, capacity, occupied };
  }

  function assertRoleAvailable(slot) {
    if (slot.available) return;
    const code = slot.reason ?? 'ROLE_BUSY';
    const messages = {
      ROLE_BUSY: 'Other active agents occupy this role capacity.',
      ROLE_OCCUPANCY_UNKNOWN: 'Retained role occupancy is unknown; capacity cannot be established.',
      ROLE_NOT_CONFIGURED: 'The role is absent from the current durable policy.',
      ROLE_POLICY_UNKNOWN: 'The effective named-role policy is unknown.',
      ROLE_RESOURCE_MISMATCH: 'This task resource does not match the effective role scope.',
    };
    fail(code, messages[code] ?? 'The effective role policy refuses this assignment.', slot);
  }

  function dependenciesComplete(task) {
    const ids = dependencyIds(task.dependencies);
    if (!ids) return false;
    return ids.every(id => {
      // A dangling edge is not a storage error. Only a genuine absence
      // is handled here, and it participates in the mutation read fence.
      if (!taskEntry(id)) {
        activeView.readGuards.set(id, null);
        return false;
      }
      return readTask(id, false).state === 'completed';
    });
  }

  function validatedDependencies(taskId, value) {
    if (!Array.isArray(value) || new Set(value).size !== value.length) {
      fail('INVALID_INPUT', 'dependencies must be a list of distinct task IDs.');
    }
    const dependencies = value.map(id => text(id, 'dependency taskId', 200));
    const visited = new Set(), visiting = new Set();
    const pending = dependencies.map(id => ({ id, leaving: false })).reverse();
    while (pending.length) {
      const { id, leaving } = pending.pop();
      if (leaving) {
        visiting.delete(id);
        visited.add(id);
        continue;
      }
      if (id === taskId || visiting.has(id)) {
        fail('DEPENDENCY_CYCLE', 'Dependencies must not refer to this task or form a cycle.', { taskId, dependencyId: id });
      }
      if (visited.has(id)) continue;
      const dependency = readTask(id, false);
      if (!dependencyIds(dependency.dependencies)) {
        fail('HELPER_PROTOCOL', 'A stored task has an invalid dependency list.', { taskId: id });
      }
      visiting.add(id);
      pending.push({ id, leaving: true });
      for (let index = dependency.dependencies.length - 1; index >= 0; index -= 1) {
        pending.push({ id: dependency.dependencies[index], leaving: false });
      }
    }
    return dependencies;
  }

  function liveOwnContinuation(task, input, actor, t) {
    return input.continueExisting === true && task.assignment &&
      holderSessionUuid(task.assignment.holder) === actor.sessionUuid && assignmentExpiryMs(task.assignment) > t;
  }

  function requireRunSuccessor(task) {
    if (!canAllocateAssignment(task)) {
      fail('ASSIGNMENT_GENERATION_EXHAUSTED',
        'No successor generation would remain to reconcile this operation after expiry.');
    }
  }

  function requireRecoverableHandoff(task) {
    if (hasUnreconciledRun(task) && !canAllocateAssignment(task, { afterClear: true })) {
      fail('ASSIGNMENT_GENERATION_EXHAUSTED',
        'No safe successor generation. Reconcile the original operation before giving up custody.');
    }
  }

  function nextAssignmentGeneration(task) {
    if (!Number.isSafeInteger(task.assignmentGeneration) || task.assignmentGeneration < 0 ||
        task.assignmentGeneration === Number.MAX_SAFE_INTEGER) {
      fail('ASSIGNMENT_GENERATION_EXHAUSTED', 'The assignment generation exceeded the safe range.');
    }
    return task.assignmentGeneration + 1;
  }

  function leaseExpiry(task, t) {
    const configuredLease = activeView.rolePolicy.header === null
      ? roleLeases.get(task.role) : currentRoleDefinition(task.role)?.leaseMs;
    const expiry = new Date(t + (configuredLease ?? leaseMs));
    if (!Number.isFinite(expiry.getTime())) {
      fail('INVALID_INPUT', 'leaseMs must produce a representable UTC expiry.', { field: 'leaseMs' });
    }
    return expiry.toISOString();
  }

  function newAssignment(task, holder, t, { preparation = task.assignment?.preparation === true } = {}) {
    if (!canAllocateAssignment(task)) {
      fail('ASSIGNMENT_GENERATION_EXHAUSTED', 'No generation would remain to release this assignment.');
    }
    const generation = nextAssignmentGeneration(task);
    const slot = roleAvailability(task, holder, t);
    assertRoleAvailable(slot);
    const expiresAt = leaseExpiry(task, t);
    task.assignmentGeneration = generation;
    task.assignment = {
      id: randomUUID(), generation: task.assignmentGeneration, holder,
      claimedAt: iso(t), expiresAt, renewalNumber: 0,
      ...(preparation ? { preparation: true } : {}),
    };
  }

  function resourceOccupant(task, t) {
    if (task.resource == null) return null;
    activeView.resourceObservations.add(task.resource);
    for (const { task: value } of resourceTaskRows(task.resource)) {
      if (value.resource !== task.resource || value.id === task.id) continue;
      const other = readTask(value.id, false);
      if (holdsResource(other, t)) return other.id;
    }
    return null;
  }

  function resourceChange(task, t, resourceId = task.resource) {
    if (resourceId == null) return [];
    activeView.resourceObservations.add(resourceId);
    const peers = resourceTaskRows(resourceId);
    let owner = task.resource === resourceId && holdsResource(task, t) ? task : null;
    for (const { task: value } of peers) {
      if (value.resource !== resourceId || value.id === task.id) continue;
      const other = readTask(value.id, false);
      if (!holdsResource(other, t)) continue;
      if (owner) fail('RESOURCE_STATE_CONFLICT', 'Multiple tasks occupy the same named resource.');
      owner = other;
    }
    // Compact policy rows omit the run resource binding; hydrate only the
    // selected peer owner and keep the mutation target's postimage intact.
    if (owner?.run && owner.id !== task.id) owner = readTask(owner.id);
    // A retained terminal run still belongs to its original resource.
    const run = owner?.run && (owner.run.resourceId == null || owner.run.resourceId === resourceId) ? owner.run : null;
    return [{
      resourceId,
      expectedNativeRevision: activeView.resources.get(resourceId)?.nativeRevision ?? null,
      record: {
        resourceId, taskId: owner?.id ?? null,
        assignmentId: owner?.assignment?.id ?? null, expiresAt: owner?.assignment?.expiresAt ?? null,
        runId: run?.runId ?? null, runState: run?.state ?? null,
      },
    }];
  }

  const factualTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString() : null;

  function hasAdministrativeBlocker(task) {
    // Untagged historical run labels keep their existing interpretation. An
    // explicit editor action records origin even when its text is unchanged.
    return task.blocker != null && (task.blockerOrigin === 'administrative'
      || !['reconciliation_required', 'operation_failed'].includes(task.blocker));
  }

  function recordInspection(task, inspection, context, t) {
    if (!inspection || inspection.runId !== task.run.runId) fail('RUN_MISMATCH', 'The inspection must identify the already linked operation.');
    if (!['running', 'completed', 'failed', 'unknown'].includes(inspection.state)) fail('INVALID_INSPECTION', 'Invalid inspection state.');
    if (task.resource != null && inspection.resourceId !== task.resource) fail('RESOURCE_MISMATCH', 'The inspected operation must use the task resource.');
    if (hookResult(verifyInspection, { task, actor: context.actor, inspection }) !== true) {
      fail('INSPECTION_UNVERIFIED', 'A trusted adapter must verify the operation inspection.');
    }
    // Reservations can precede OS identity. Unknown observations cannot erase
    // the first trusted started identity or substitute a different process.
    const instance = copy(task.run.instance ?? {});
    for (const field of ['runnerKind', 'runnerId', 'processId', 'startFingerprint']) {
      const observed = inspection.instance?.[field];
      if (instance[field] != null && observed != null && instance[field] !== observed) {
        fail('RUN_IDENTITY_MISMATCH', 'The inspection identifies a different operation instance.');
      }
      if (inspection.state !== 'unknown' && instance[field] == null && observed != null) instance[field] = copy(observed);
    }
    if (Object.keys(instance).length) task.run.instance = instance;
    task.run.state = inspection.state;
    task.run.inspection = { ...copy(inspection), recordedAt: iso(t) };
    if (!hasAdministrativeBlocker(task)) {
      task.blocker = inspection.state === 'unknown' ? 'reconciliation_required' : inspection.state === 'failed' ? 'operation_failed' : null;
      delete task.blockerOrigin;
    }
    if (inspection.state !== 'unknown') {
      task.lastConfirmed = {
        action: `operation_${inspection.state}`,
        factualAt: factualTime(inspection.state === 'running' ? inspection.startedAt : inspection.finishedAt),
        observedAt: factualTime(inspection.observedAt), recordedAt: iso(t),
        evidence: inspection.receiptRef ?? task.run.receiptRef ?? null,
        runId: task.run.runId, by: copy(context.actor),
      };
    }
    // Retain only this verified observation's original presentation facts.
    // A later task state or a complete historical inspection is not evidence.
    return Object.fromEntries(
      ['runId', 'state', 'runnerState', 'receiptRef', 'observedAt', 'observationRef']
        .filter(field => typeof inspection[field] === 'string')
        .map(field => [field, inspection[field]]));
  }

  function matchesCandidateFilters(task, filters) {
    return (!filters.role || task.role === filters.role)
      && (!filters.resource || task.resource === filters.resource)
      && task.id !== filters.skip;
  }

  function orderedCandidates(filters, at) {
    ensurePolicyView();
    return [...activeView.tasks.values()].map(entry => entry.task)
      .filter(task => ['open', 'in_progress', 'waiting', 'blocked'].includes(task.state)
        && matchesCandidateFilters(task, filters))
      .sort((a, b) => recentFirst(at, a, b) || roleRank(effectiveRoleRanking(a.role)) - roleRank(effectiveRoleRanking(b.role))
        || a.priority - b.priority || Date.parse(a.createdAt) - Date.parse(b.createdAt)
        || Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)));
  }

  function ordersAt(t) {
    return activeView.directives ??= sqliteCall('directives', { at: t });
  }

  function nextTaskInView(filters, t, tasks = orderedCandidates(filters, t), claimInput = {}) {
    const candidateActor = filters.actor ? actorOf(filters.actor) : null;
    for (const value of tasks) {
      let task = readTask(value.id, false);
      if (!matchesCandidateFilters(task, filters) || stopped(ordersAt(t), candidateActor, task)) continue;
      if (!candidateActor && task.role !== null && activeView.rolePolicy.header === null && missingProfileRole(task.role)) continue;
      // A fresh claim and an expired takeover both increment these coordinates.
      if (!canAllocateAssignment(task) || !hasRevisionRoom(task, 'assign')) continue;
      if (task.assignment !== null) {
        if (filters.includeExpired !== true || !candidateActor || takeoverLeaseRefusal(task.assignment, t)) continue;
        // The retained assignment must also fit a native takeover context: its
        // own generation, and either an ID a caller can supply or no ID at all.
        const heldId = task.assignment.id;
        if (task.assignment.generation !== task.assignmentGeneration || (heldId != null &&
          (typeof heldId !== 'string' || heldId.length > 200 || !heldId.trim()))) continue;
        task = readTask(value.id);
        if (hookResult(authorize, { action: 'takeover', task, input: {}, actor: candidateActor, projectId }) !== true) continue;
      }
      // Reopening can retain a blocker while returning the task to open.
      if (task.state === 'blocked' || task.blocker) {
        if (task.blocker !== 'reconciliation_required') continue;
        // The policy projection omits origin; hydrate only this candidate
        // before granting the run-reconciliation exception.
        task = readTask(task.id);
        if (hasAdministrativeBlocker(task)) continue;
      }
      const dependenciesReady = dependenciesComplete(task);
      if (!dependenciesReady && !hasUnreconciledRun(task)) continue;
      if (resourceOccupant(task, t) || !roleAvailability(task, candidateActor, t).available) continue;
      if (task.resource && sqliteCall('queueBlocks', { resource: task.resource, task: task.id, actor: candidateActor, at: t })) continue;
      if (task.assignment === null && candidateActor) {
        // Ordinary claims deny only explicit false; the eventual mutation checks again.
        task = readTask(task.id);
        if (hookResult(authorize, { action: 'claim', task, input: claimInput, actor: candidateActor, projectId }) === false) continue;
      }
      const criticalityReason = (activeView.rolePolicy.header === null ? roleRanking.size : activeView.rolePolicy.header.roleCount)
        ? `criticality=${effectiveRoleRanking(task.role)?.criticality ?? 'unconfigured'}; ` : '';
      const action = task.assignment === null ? 'claim' : 'takeover';
      return { ...readTask(task.id), selectionReason: criticalityReason + `priority=${task.priority}; created_at/id_tiebreak; dependencies=${dependenciesReady ? 'completed' : 'pending_existing_run_reconciliation'}; resource=${task.resource == null ? 'none' : 'available_for_this_task'}; ${action}_required` };
    }
    return null;
  }

  // Personal advice is distinct from the claim/takeover selector used by
  // role join and takeover enumeration. All rankings share one read and clock.
  function personalNext(filters, t) {
    const actor = actorOf(filters.actor);
    const focus = filters.focusTaskIds;
    if (focus !== undefined && (!Array.isArray(focus) ||
        !Array.from(focus).every(id => typeof id === 'string' && id.trim() && id.length <= 200))) {
      fail('INVALID_INPUT', 'policy.focusTaskIds must contain valid task IDs.');
    }
    const scope = focus === undefined ? null : new Set(focus);
    const ordered = orderedCandidates({}, t);
    const roles = new Set(), own = [], queue = [], skipped = {};
    let hasAssignment = false;
    let firstSkipped;
    function omit(task, reason) {
      skipped[reason] = (skipped[reason] ?? 0) + 1;
      firstSkipped ??= { id: task.id, reason };
    }
    for (const task of ordered) {
      const lease = roleAssignmentState(task, t);
      const mine = lease.state === 'live' && lease.sessionUuid === actor.sessionUuid;
      if (mine && task.assignment.generation === task.assignmentGeneration) {
        hasAssignment = true;
        if (task.role) roles.add(task.role);
      }
      if (!matchesCandidateFilters(task, filters) || (scope && !scope.has(task.id))) {
        if (mine) omit(task, task.id === filters.skip ? 'skipped' : 'outsideScope');
        continue;
      }
      if (stopped(ordersAt(t), actor, task)) {
        if (mine || !task.assignment || lease.state === 'expired') omit(task, 'directive');
        continue;
      }
      if (!mine) {
        if (lease.state === 'unassigned' || lease.state === 'expired') queue.push(task);
        else if (holderSessionUuid(task.assignment?.holder) === actor.sessionUuid) omit(task, 'unknownLease');
        continue;
      }
      if (!canRecordContinuation(task)) omit(task, 'invalidFence');
      else if (task.blocker || task.state === 'blocked') omit(task, 'blocked');
      else if (hasUnreconciledRun(task)) omit(task, 'inspectRun');
      else if (task.state === 'waiting') omit(task, 'waiting');
      else if (!dependenciesComplete(task)) omit(task, 'dependencies');
      else if (resourceOccupant(task, t)) omit(task, 'resourceBusy');
      else own.push(task);
    }
    const answer = (task, action, basis) => ({ task, selection: { action, basis,
      ...(firstSkipped && { skipped, firstSkipped }) } });
    if (own.length) {
      // Prefer a fresh checkpoint over an older assignment at equal priority.
      own.sort((a, b) => roleRank(effectiveRoleRanking(a.role)) - roleRank(effectiveRoleRanking(b.role))
        || a.priority - b.priority || Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
      const task = readTask(own[0].id);
      for (const other of own.slice(1)) omit(other, 'lowerRank');
      return answer({ ...task, selectionReason: 'own_live_assignment; priority=' + task.priority +
        '; continue_without_claim' }, 'continue', 'assigned');
    }
    // Keep stale work out of a busy agent's automatic queue, including
    // other work streams in the same role. Explicit takeover discovery and
    // selectors remain available. Within each tier keep the Store ordering.
    const same = task => roles.has(task.role);
    const explicit = filters.role !== undefined || filters.resource !== undefined || scope !== null;
    const tiers = [[], [], [], []];
    for (const task of queue) {
      const expired = task.assignment !== null;
      // A removed profile role precludes a fresh claim. Existing assignments
      // retain their own rules, and a durable catalogue supersedes the profile.
      if (!expired && task.role !== null && activeView.rolePolicy.header === null && missingProfileRole(task.role)) {
        omit(task, 'roleNotFound');
        continue;
      }
      if (expired && hasAssignment && !explicit) {
        omit(task, 'expiredOutsideFocus');
        continue;
      }
      if (!explicit && inactive(task, t)) {
        omit(task, 'inactive');
        continue;
      }
      tiers[(same(task) ? 0 : 2) + Number(expired)].push(task);
    }
    for (const tier of tiers) {
      if (!tier.length) continue;
      const task = nextTaskInView(filters, t, tier);
      if (task) return answer(task, task.assignment ? 'takeover' : 'claim',
        same(task) ? 'heldRole' : scope ? 'focus' : 'queue');
    }
    return answer(null, 'none', 'noEligibleWork');
  }

  function getRoleContext(roleIds, filters = {}) {
    // Omitted selectors discover configured roles; explicit selections stay bounded.
    const discoverConfiguredRoles = roleIds === undefined && filters.useEffectiveRoleIds === true;
    // forEach skips holes; selectedRoleIds checks every position.
    if (!discoverConfiguredRoles) roleIds = selectedRoleIds(roleIds);
    if (filters.useEffectiveRoleIds !== undefined && typeof filters.useEffectiveRoleIds !== 'boolean') {
      fail('INVALID_INPUT', 'useEffectiveRoleIds must be a boolean.');
    }
    const continuationInput = filters.continuationInput;
    if (continuationInput !== undefined && (continuationInput === null
      || typeof continuationInput !== 'object' || Array.isArray(continuationInput))) {
      fail('INVALID_INPUT', 'continuationInput must be an object.');
    }
    return withView(() => {
      const t = serverNow();
      const rolePolicy = completeRolePolicyInView();
      // Explicit role IDs remain a candidate filter unless discovery is requested.
      const candidateRoleIds = filters.useEffectiveRoleIds === true && rolePolicy.header !== null
        ? rolePolicy.roles.map(role => role.id)
        : discoverConfiguredRoles ? [...roleCapacities.keys()] : roleIds;
      const ordered = orderedCandidates({}, t);
      const candidateActor = filters.actor ? actorOf(filters.actor) : null;
      const actorId = candidateActor?.sessionUuid ?? null;
      // Coverage needs all roles. Own assignments may be offered as continuation
      // or reconciliation cards across roles, so preserve those complete DTOs.
      const tasks = [...activeView.tasks.values()].map(({ task }) => readTask(task.id,
        actorId !== null && task.state !== 'completed' && assignmentExpiryMs(task.assignment) > t
        && typeof task.assignment?.holder?.sessionUuid === 'string'
        && task.assignment.holder.sessionUuid.toLowerCase() === actorId));
      const continuationAdmission = continuationInput === undefined || candidateActor === null ? null
        : { actorId, input: copy(continuationInput), taskIds: [] };
      if (continuationAdmission) {
        for (const task of tasks) {
          // A retained operation or preparation can appear in older advisory
          // projections without write fences. A live Store has the full card.
          if ((task.run || task.assignment?.preparation) && liveOwnContinuation(task, continuationInput, candidateActor, t)
              && !canRecordContinuation(task)) {
            (continuationAdmission.unwritableTaskIds ??= []).push(task.id);
          }
          if (!['open', 'in_progress', 'waiting'].includes(task.state) || task.blocker
            || task.run !== null || task.assignment?.preparation === true
            || !liveOwnContinuation(task, continuationAdmission.input, candidateActor, t)
            || !dependenciesComplete(task) || resourceOccupant(task, t)) continue;
          if (stopped(ordersAt(t), candidateActor, task)) continue;
          if (hookResult(authorize, { action: 'claim', task, input: continuationAdmission.input,
            actor: candidateActor, projectId }) !== false) continuationAdmission.taskIds.push(task.id);
        }
      }
      // Preserve candidate order without copying unrelated roles for each selection.
      const orderedByRole = new Map();
      for (const task of ordered) {
        if (!orderedByRole.has(task.role)) orderedByRole.set(task.role, []);
        orderedByRole.get(task.role).push(task);
      }
      const candidates = candidateRoleIds.map(roleId => ({ roleId,
        task: nextTaskInView({ ...filters, role: roleId }, t, orderedByRole.get(roleId) ?? [], continuationInput),
      }));
      return { tasks, candidates, observedAt: iso(t), rolePolicy: copy(rolePolicy),
        ...(continuationInput === undefined ? {} : { continuationAdmission }) };
    });
  }

  function reconcileCommit(requestId, digest, includeOutcome, cause, renewalGuardFailed = false) {
    hookCache.reconciled = true;
    let lookupFailed = false, receiptLookupError;
    try {
      const recovered = previousResult(requestId, digest, { reconcile: true });
      if (recovered !== null) return includeOutcome
        ? { result: copy(recovered), replayed: true } : copy(recovered);
    } catch (lookupError) {
      if (['REQUEST_ID_CONFLICT', 'ALREADY_COMMITTED'].includes(lookupError?.code)) throw lookupError;
      lookupFailed = true;
      receiptLookupError = lookupError;
    }
    const summary = value => Object.fromEntries(['name', 'code', 'message', 'errcode'].map(key => {
      let field;
      try { field = value?.[key]; } catch {}
      return [key, typeof field === 'string' || (typeof field === 'number' && Number.isFinite(field)) ? field : null];
    }));
    const owns = key => cause !== null && (typeof cause === 'object' || typeof cause === 'function') &&
      Object.hasOwn(cause, key);
    const primaryError = owns('primaryError') ? cause.primaryError : cause;
    const failure = new StoreError(renewalGuardFailed ? cause.code : 'COMMIT_UNCONFIRMED',
      renewalGuardFailed
        ? (cause.code === 'RENEWAL_CONFLICT' && renewalConflict(cause.details, true).message) ||
          'Original renewal outcome unknown. Keep the original request ID and observed counter.'
        : 'No authoritative receipt confirmed this commit; inspect the same request ID before another write.', {
        ...(renewalGuardFailed ? copy(cause.details ?? {}) : {}),
        requestId, digest, operation: hookCache.intent?.operation ?? null,
        indeterminate: true, effect: 'unknown',
        ...(renewalGuardFailed ? { currentAttemptEffect: 'absent', retryable: false } : {}),
        failure: summary(cause), primaryFailure: summary(primaryError),
        ...(owns('rollbackError') ? { rollbackFailure: summary(cause.rollbackError) } : {}),
        ...(lookupFailed ? { receiptLookupFailure: summary(receiptLookupError) } : {}),
      });
    // Reconciliation may replace the outer message, never the original cause.
    Object.defineProperties(failure, {
      cause: { value: cause, configurable: true },
      primaryError: { value: primaryError, configurable: true },
      ...(owns('rollbackError') ? { rollbackError: { value: cause.rollbackError, configurable: true } } : {}),
      ...(lookupFailed ? { receiptLookupError: { value: receiptLookupError, configurable: true } } : {}),
    });
    throw failure;
  }

  function withMutation(work, outcomeContext) {
    assertOpen();
    // Provenance describes prior dispatch, never the mutation's canonical intent.
    // Supplied IDs, missing receipts and a matching first counter prove no such
    // provenance. The caller must retain its actual history across this call.
    if (outcomeContext !== undefined && (!outcomeContext || typeof outcomeContext !== 'object' ||
        Array.isArray(outcomeContext) || Object.keys(outcomeContext).length !== 1 ||
        Object.keys(outcomeContext)[0] !== 'priorDispatch' ||
        !['none', 'uncertain', 'unspecified'].includes(outcomeContext.priorDispatch))) {
      fail('INVALID_INPUT', 'outcomeContext requires priorDispatch: none, uncertain or unspecified.',
        { field: 'outcomeContext' });
    }
    const priorDispatch = outcomeContext?.priorDispatch ?? 'unspecified';
    if (activeView || hookCache) fail('STORE_REENTRANT', 'A store mutation cannot be nested inside another store operation.');
    // Observe external evidence before taking the writer lock. After a definite
    // unrelated CAS rejection, one locked pure plan reuses those observations.
    hookCache = { values: new Map(), retrying: false, writerActive: false, reconciled: false, intent: null,
      observing: false, collectionObserved: false, priorDispatch };
    try {
      return work();
    } catch (cause) {
      const renewalGuardFailed = hookCache.intent?.operation === 'renew' &&
        hookCache.priorDispatch !== 'none' && RENEWAL_GUARD_ERRORS.has(cause?.code);
      if ((renewalGuardFailed || cause?.code === 'COMMIT_UNCONFIRMED' || cause?.details?.indeterminate === true) &&
          !hookCache.reconciled && hookCache.intent) {
        const { requestId, digest, includeOutcome } = hookCache.intent;
        return reconcileCommit(requestId, digest, includeOutcome, cause, renewalGuardFailed);
      }
      throw cause;
    } finally { hookCache = null; }
  }

  function mutation(...args) {
    return withMutation(() => applyMutation(...args), args[5]?.outcomeContext);
  }

  function mutationIntent(requestId, request, includeOutcome) {
    const requestCanonical = canonicalJSON(request);
    const digest = createHash('sha256').update(requestCanonical).digest('hex');
    if (hookCache.intent && (hookCache.intent.requestId !== requestId || hookCache.intent.digest !== digest)) {
      fail('REQUEST_ID_CONFLICT', 'The original request changed during its transaction retry.');
    }
    hookCache.intent ??= { requestId, digest, includeOutcome, operation: request.operation };
    // The durable result stays historical; only the wrapper describes this call.
    const outcome = (result, replayed) => includeOutcome
      ? { result: copy(result), replayed } : copy(result);
    return { requestCanonical, digest, outcome };
  }

  function assertPlanObservations(commitInput) {
    for (const observed of commitInput.readGuards) {
      requireExecutionBudget(activeOperationContext);
      if ((taskEntry(observed.id)?.nativeRevision ?? null) !== observed.nativeRevision) {
        fail('STORE_BUSY', 'A task read by the original plan changed; inspect and explicitly retry the same request ID.',
          { retryable: false, taskId: observed.id });
      }
    }
    assertRolePolicyRevision(activeView.rolePolicy.header, commitInput.expectedPolicyRevision, { projectId });
    // Member guards cannot fence insertions, empty collections or an event tail.
    if (hookCache.collectionObserved) {
      requireExecutionBudget(activeOperationContext);
      if (activeView.ledger.seq !== commitInput.expectedLedger.seq ||
          activeView.ledger.nativeRevision !== commitInput.expectedLedger.nativeRevision) {
        fail('STORE_BUSY', 'A collection read by the original hook may have changed; inspect and explicitly retry the same request ID.',
          { retryable: false });
      }
    }
  }

  function commitPlanned({ commitOp, commitInput, requestId, digest, outcome, classify, replan }) {
    // The planner prepares the initial task payload before the writer; a cached
    // replan prepares again inside that same retained writer and control context.
    const commitPrepared = commitOp === 'commit'
      ? bridge.prepareCommit(commitInput, { operationContext: activeOperationContext }) : null;
    // One acquired writer covers definite conflict classification and at most one
    // cached pure replan. Unknown outcomes escape before outer reconciliation.
    return bridge.transaction(() => {
      const previousWriterActive = hookCache.writerActive;
      hookCache.writerActive = true;
      try {
        try {
          const committed = commitPrepared ? commitPrepared() : sqliteCall(commitOp, commitInput);
          if (!committed.result || committed.result.requestId !== requestId || typeof committed.replayed !== 'boolean') {
            fail('COMMIT_UNCONFIRMED', 'The storage adapter response did not confirm the requested transaction.', { indeterminate: true });
          }
          return outcome(committed.result, committed.replayed);
        } catch (error) {
          if (error?.code !== 'CAS_CONFLICT') throw error;
          const concurrent = previousResult(requestId, digest, { retainedWriter: true });
          if (concurrent !== null) return outcome(concurrent, true);
          try {
            return withView(() => {
              const prior = previousEvidenceResult(requestId, digest, activeView.requestEvidence);
              if (prior !== null) return outcome(prior, true);
              classify();
              assertPlanObservations(commitInput);
              fail('STORE_BUSY', 'The state changed before commit; inspect and explicitly retry the same request ID.', { retryable: true });
            }, requestId, [], false);
          } catch (cause) {
            if (cause == null) throw cause;
            if (hookCache.retrying || cause.code !== 'STORE_BUSY' || cause.details?.retryable !== true) throw cause;
            hookCache.retrying = true;
            return replan();
          }
        }
      } finally { hookCache.writerActive = previousWriterActive; }
    }, { operationContext: activeOperationContext, plannedWrite: true });
  }

  // retainedWriter is private orchestration state, separate from caller options.
  function applyMutation(operation, targetId, input, context, change, { includeOutcome = false } = {}, retainedWriter = false) {
    assertOpen();
    if (activeView) fail('STORE_REENTRANT', 'A store mutation cannot be nested inside another store operation.');
    const actor = actorOf(context?.actor);
    const requestId = text(context?.requestId, 'requestId', 200);
    const expectedRevision = context?.expectedRevision ?? null;
    const assignmentId = context?.assignmentId ?? null;
    const assignmentGeneration = context?.assignmentGeneration;
    const expectedRenewalNumber = context?.expectedRenewalNumber;
    const renewing = operation === 'renew';
    if (targetId !== null && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1)) {
      fail('REVISION_REQUIRED', 'A mutation requires the expected task revision.');
    }
    if (assignmentId !== null) text(assignmentId, 'assignmentId', 200);
    // Absence remains absent for exact historical replay; fresh ownership
    // transitions require their observed generation before changing any task.
    const request = { projectId, operation, targetId, actor, expectedRevision, assignmentId,
      ...(assignmentGeneration === undefined ? {} : { assignmentGeneration }),
      ...(renewing && expectedRenewalNumber !== undefined ? { expectedRenewalNumber } : {}), input };
    const captured = captureProjectOwnerRequest({ request, requestId,
      expectedPolicyRevision: context?.expectedPolicyRevision, proof: context?.ownerProof,
      publicInput: context?.ownerPublicInput });
    const effectiveInput = captured === null ? input : captured.executionRequest.input;
    const retryContext = captured === null ? context : {
      actor: captured.intent.actor, requestId: captured.intent.requestId,
      expectedRevision: captured.intent.operands.expectedRevision,
      assignmentId: captured.intent.operands.assignmentId,
      assignmentGeneration: captured.intent.operands.assignmentGeneration,
      expectedRenewalNumber: captured.intent.operands.expectedRenewalNumber,
      expectedPolicyRevision: captured.intent.expectedPolicyRevision, ownerProof: captured.proof,
      ...(operation === 'wait' ? { ownerPublicInput: captured.intent.operands.input } : {}),
    };
    const { requestCanonical, digest, outcome } = mutationIntent(requestId,
      captured?.canonicalRequest ?? request, includeOutcome);
    // Replay precedes current state, authorization, verifier and clock checks.
    const previous = previousResult(requestId, digest, { retainedWriter });
    if (previous !== null) return outcome(previous, true);
    requireExecutionBudget(activeOperationContext);
    let commitInput, replayed = null;
    withView(() => {
      // A peer may have committed this request after the initial fast lookup.
      // Receipt and planning state must describe the same SQLite snapshot.
      const prior = previousEvidenceResult(requestId, digest, activeView.requestEvidence);
      if (prior !== null) {
        replayed = outcome(prior, true);
        return;
      }
      if (effectiveInput && typeof effectiveInput === 'object' && Object.hasOwn(effectiveInput, 'assignmentGeneration')) {
        fail('INVALID_INPUT', 'assignmentGeneration belongs in the mutation context, not its input.');
      }
      if (assignmentGeneration !== undefined && (!Number.isSafeInteger(assignmentGeneration) || assignmentGeneration < 0)) {
        fail('INVALID_INPUT', 'context.assignmentGeneration must be a nonnegative safe integer.', { field: 'assignmentGeneration' });
      }
      const before = targetId === null ? null : readTask(targetId);
      if (before && before.revision !== expectedRevision) {
        fail('REVISION_CONFLICT', 'The task changed since it was read.', { expectedRevision, actualRevision: before.revision });
      }
      let owner = null, t;
      if (captured !== null) {
        t = serverNow();
        owner = ownerAuthorization(captured, t);
      }
      if (operation === 'technical_review')
        hookCache.reviewSet ??= { manifest: sqliteCall('manifest', { taskId: targetId }) };
      allowed(operation, before, effectiveInput, actor, owner === null &&
        ['edit', 'cancel', 'reopen', 'author_acceptance', 'finish', 'launch', 'reassign', 'takeover', 'technical_review'].includes(operation), owner);
      t ??= serverNow();
      const ctx = owner === null
        ? { actor, requestId, expectedRevision, assignmentId, assignmentGeneration, expectedRenewalNumber }
        : { actor: owner.intent.actor, requestId: owner.intent.requestId,
          expectedRevision: owner.intent.operands.expectedRevision,
          assignmentId: owner.intent.operands.assignmentId,
          assignmentGeneration: owner.intent.operands.assignmentGeneration,
          expectedRenewalNumber: owner.intent.operands.expectedRenewalNumber, ownerAuthorization: owner };
      const changeInput = owner === null ? effectiveInput : owner.executionInput;
      const { task, details = {}, action = operation } = change(before && copy(before), changeInput, ctx, t);
      if (!STATES.has(task.state)) fail('INVALID_STATE', 'Invalid task state.');
      task.revision = before ? before.revision + (renewing ? 0 : 1) : 1;
      if (!Number.isSafeInteger(task.revision)) fail('REVISION_EXHAUSTED', 'The task revision exceeded the safe range.');
      // Check the postimage inside the same CAS as the event, including
      // neutral edits. Only a change of custody may spend the successor slot.
      if (!renewing && hasUnreconciledRun(task)) {
        const acquiring = ['claim', 'takeover', 'transfer', 'reassign'].includes(operation)
          && !details.continued && hasUnreconciledRun(before);
        const cleared = ['cancelled', 'completed', 'awaiting_author'].includes(task.state);
        const external = hasAdministrativeBlocker(task) && (cleared || !task.assignment);
        const needed = (acquiring ? 1 : 2) + Number(cleared) + Number(external);
        if (!hasRevisionRoom(task, needed)) {
          fail('REVISION_EXHAUSTED', 'Keep enough task revisions to reconcile the original operation.', { needed });
        }
      }
      task.updatedAt = iso(t);
      if (operation !== 'handoff' || changeInput.kind !== 'read')
        recordHolderWork(task, before, ctx.actor, operation, task.updatedAt);
      recordNextUpdate(task, before, operation, changeInput, details, task.updatedAt);
      const eventSeq = renewing ? null : activeView.ledger.seq + 1;
      if (!renewing && !Number.isSafeInteger(eventSeq)) fail('EVENT_SEQUENCE_EXHAUSTED', 'The event sequence exceeded the safe range.');
      const event = renewing ? null : {
        seq: eventSeq, id: randomUUID(), projectId, taskId: task.id, action, at: iso(t), actor,
        beforeRevision: before?.revision ?? 0, afterRevision: task.revision,
        details: {
          ...details, requestId, stateBefore: before?.state ?? null, stateAfter: task.state,
          assignmentBefore: before?.assignment?.id ?? null, assignmentAfter: task.assignment?.id ?? null,
          // An imported assignment can lack an ID. Preserve the observed recipient
          // without minting an ID or treating unrelated unnamed tenures as one.
          ...(before?.assignment && before.assignment.id == null
            ? { unnamedHolderBefore: holderSessionUuid(before.assignment.holder) } : {}),
          ...(owner === null ? {} : { projectOwner: owner.audit }),
        },
      };
      const response = { task, eventSeq, requestId };
      const resourceChanges = resourceChange(task, t);
      if (before?.resource != null && before.resource !== task.resource) {
        resourceChanges.push(...resourceChange(task, t, before.resource));
      }
      // Member task guards cannot fence a new role occupant or a cached external
      // collection answer. Those plans retain their original ledger guard.
      // Each named-resource scan is instead fenced by that resource's CAS,
      // including an observed absence and both sides of a resource move.
      const guardedResources = new Set(resourceChanges.map(change => change.resourceId));
      const resourceScansGuarded = [...activeView.resourceObservations]
        .every(resourceId => guardedResources.has(resourceId));
      const independentLedger = !hookCache.collectionObserved &&
        activeView.roleTaskSelections.size === 0 && resourceScansGuarded;
      commitInput = {
        allocateEventSequence: !renewing && independentLedger,
        allowIndependentLedgerAdvance: renewing && independentLedger,
        expectedLedger: copy(activeView.ledger),
        expectedPolicyRevision: activeView.rolePolicy.header?.revision ?? null,
        target: { id: task.id, expectedNativeRevision: before ? activeView.tasks.get(before.id).nativeRevision : null, task },
        readGuards: [...activeView.readGuards].map(([id, nativeRevision]) => ({ id, nativeRevision })),
        resourceChanges, event, ...decisionGuard(operation, actor.sessionUuid, options, fail),
        receipt: { requestId, digest, operation, at: iso(t), requestCanonical, result: response },
        ...((['transfer', 'wait', 'resume', 'finish', 'launch', 'renew', 'bind_resource'].includes(operation) ||
          (operation === 'handoff' && details.holderAction) ||
          (operation === 'claim' && details.continued === true) ||
          (operation === 'release' && details.releaseAuthority === 'holder'))
          ? { validUntilMs: assignmentExpiryMs(before.assignment) } : {}),
        ...(operation === 'takeover' ? { takeoverExpiryMs: assignmentExpiryMs(before.assignment) } : {}),
      };
      if (operation === 'technical_review')
        commitInput.reviewWrite = { operation: 'record', seat: activeView.reviewerSeat ?? null,
          retain: options.retainReviewerDecision === true, ...hookCache.reviewSet };
      if (activeView.consumingReview) commitInput.reviewWrite = { operation: 'consume', proof: activeView.proof };
      if (activeView.reviewerSeat && !activeView.proof) {
        commitInput.validUntilMs = Math.min(commitInput.validUntilMs ?? Infinity, activeView.reviewerSeat.expiresMs);
      }
      if (owner !== null) {
        commitInput.validUntilMs = projectOwnerCommitDeadline({
          authorization: owner, currentValidUntilMs: commitInput.validUntilMs,
        });
      }
    }, requestId, targetId === null ? [] : [targetId], false);
    if (replayed !== null) return replayed;

    return commitPlanned({
      commitOp: 'commit', commitInput, requestId, digest, outcome,
      classify() {
        if (captured !== null) assertRolePolicyRevision(activeView.rolePolicy.header,
          captured.intent.expectedPolicyRevision, { projectId });
        if (targetId !== null) {
          const current = readTask(targetId, false);
          if (current.revision !== expectedRevision) fail('REVISION_CONFLICT', 'The task changed before its conditional write.', { expectedRevision, actualRevision: current.revision });
          if (renewing) {
            held(current, { actor, assignmentId, assignmentGeneration }, serverNow());
            observedRenewalNumber(current, expectedRenewalNumber);
          }
          const continuing = operation === 'claim' && current.assignment != null &&
            current.assignment.id === assignmentId && current.assignment.generation === assignmentGeneration &&
            current.assignmentGeneration === assignmentGeneration && liveOwnContinuation(current, effectiveInput, actor, serverNow());
          if (operation === 'claim') {
            const preparedContinuation = continuing && current.assignment.preparation === true;
            const runContinuation = continuing && hasUnreconciledRun(current);
            const releasedRunRecovery = current.assignment === null && hasUnreconciledRun(current);
            if (effectiveInput.prepare !== true && !preparedContinuation && !runContinuation && !releasedRunRecovery && !dependenciesComplete(current)) {
              fail('DEPENDENCY_BLOCKED', 'A dependency has not completed.');
            }
            const occupant = resourceOccupant(current, serverNow());
            if (occupant) fail('RESOURCE_BUSY', 'Another task holds this named resource.', { resource: current.resource, taskId: occupant });
          }
          if (operation === 'bind_resource') {
            const occupant = resourceOccupant({ ...current, resource: effectiveInput.resource }, serverNow());
            if (occupant) fail('RESOURCE_BUSY', 'Another task holds this named resource.', { resource: effectiveInput.resource, taskId: occupant });
          }
          // Continuing the same live assignment does not admit a new role holder.
          if (!continuing && ['claim', 'takeover', 'transfer', 'reassign'].includes(operation)) {
            const holder = ['claim', 'takeover'].includes(operation) ? actor : actorOf(effectiveInput.to);
            const slot = roleAvailability(current, holder, serverNow());
            assertRoleAvailable(slot);
          }
        } else if (taskEntry(commitInput.target.id)) {
          fail('TASK_EXISTS', 'This task ID already exists.');
        }
      },
      replan: () => applyMutation(operation, targetId, effectiveInput, retryContext, change, { includeOutcome }, true),
    });
  }

  function ownerAuthorization(capture, nowMs, header = activeView.rolePolicy.header) {
    if (capture === null) return null;
    const policy = normalizeRolePolicyHeader(header, { projectId });
    const state = policy?.projectOwner;
    if (state == null) fail('PROJECT_OWNER_NOT_CONFIGURED', 'The selected project has no registered owner.');
    return authorizeProjectOwnerRequest({
      capture, ownerBinding: state.binding,
      storedGrant: state.grants.find(grant => grant.grantId === capture.grantId),
      policyHeader: policy, nowMs,
    });
  }

  function applyRolePolicyUpdate(input, context, { includeOutcome = false } = {}, retainedWriter = false) {
    assertOpen();
    if (activeView) fail('STORE_REENTRANT', 'A store mutation cannot be nested inside another store operation.');
    const actor = actorOf(context?.actor);
    const requestId = text(context?.requestId, 'requestId', 200);
    const expectedPolicyRevision = context?.expectedPolicyRevision;
    if (expectedPolicyRevision !== null &&
        (!Number.isSafeInteger(expectedPolicyRevision) || expectedPolicyRevision < 1)) {
      fail('ROLE_POLICY_REVISION_REQUIRED', 'Supply the observed policy revision, or explicit null for unknown.');
    }
    const operation = 'role_policy_update';
    const originalRequest = { projectId, operation, actor, expectedPolicyRevision, input };
    const ownerControl = input !== null && typeof input === 'object' && Object.hasOwn(input, 'projectOwner');
    const captured = ownerControl
      ? captureProjectOwnerPolicyRequest({ projectId, input, actor, requestId, expectedPolicyRevision,
        proof: context?.ownerProof })
      : captureProjectOwnerRequest({ request: originalRequest, requestId, expectedPolicyRevision,
        proof: context?.ownerProof });
    const request = captured?.canonicalRequest ?? originalRequest;
    const effectiveInput = captured ? request.input : input;
    const capturedProof = captured === null ? undefined : ownerControl
      ? captured.bootstrapProof ?? captured.authorizationCapture.proof : captured.proof;
    const retryContext = captured
      ? { actor, requestId, expectedPolicyRevision, ownerProof: capturedProof } : context;
    const { requestCanonical, digest, outcome } = mutationIntent(requestId, request, includeOutcome);
    const previous = previousResult(requestId, digest, { retainedWriter });
    if (previous !== null) return outcome(previous, true);
    requireExecutionBudget(activeOperationContext);
    let commitInput, replayed = null;
    withView(() => {
      const prior = previousEvidenceResult(requestId, digest, activeView.requestEvidence);
      if (prior !== null) {
        replayed = outcome(prior, true);
        return;
      }
      const delta = ownerControl ? null : normalizeRolePolicyDelta(effectiveInput);
      const ids = delta === null ? [] : [...delta.upsert.map(role => role.id), ...delta.remove];
      const policy = getRolePolicy({ roleIds: ids });
      assertRolePolicyRevision(policy.header, expectedPolicyRevision, { projectId });
      const rows = new Map(policy.roles.map(role => [role.id, role]));
      if (captured === null) allowed(operation, null, effectiveInput, actor, true);
      const t = serverNow();
      let plan, witness, validUntilMs;
      if (ownerControl) {
        plan = planProjectOwnerPolicyUpdate({ capture: captured, header: policy.header,
          trustedBootstrap: ownerBootstrap, nowMs: t });
        allowed(operation, null, effectiveInput, actor);
        witness = plan.audit;
        validUntilMs = plan.validUntilMs;
      } else {
        const owner = ownerAuthorization(captured, t, policy.header);
        const selected = { header: policy.header,
          selectedRoles: ids.map(id => ({ id, role: rows.get(id) ?? null })) };
        if (owner !== null) {
          allowed(operation, null, effectiveInput, actor);
          plan = planRolePolicyDelta(selected, delta, { projectId, actor, expectedPolicyRevision });
          witness = owner.audit;
          validUntilMs = owner.validUntilMs;
        } else {
          const observed = rolePolicyAuthorityObservation(actor, t);
          const authorityRoles = getRolePolicy({ roleIds: observed.authority.roleIds }).roles;
          plan = planRolePolicyUpdate(selected, delta, { projectId, actor, expectedPolicyRevision },
            { ...observed.authority, roles: authorityRoles });
          witness = observed.witness;
          validUntilMs = witness.validUntilMs;
        }
      }
      const eventSeq = activeView.ledger.seq + 1;
      if (!Number.isSafeInteger(eventSeq)) fail('EVENT_SEQUENCE_EXHAUSTED', 'The event sequence exceeded the safe range.');
      const event = {
        seq: eventSeq, id: randomUUID(), projectId, subjectKind: 'role_policy', taskId: null,
        action: operation, at: iso(t), actor, beforeRevision: expectedPolicyRevision,
        afterRevision: plan.header.revision,
        details: { requestId, changedRoleIds: plan.upsert.map(role => role.id), removedRoleIds: plan.removedRoleIds,
          requestSeedCompatible: captured === null && expectedPolicyRevision === null &&
            Object.keys(effectiveInput).length === 2 && Object.hasOwn(effectiveInput, 'upsert') &&
            Object.hasOwn(effectiveInput, 'remove') && Array.isArray(effectiveInput.upsert) &&
            Array.isArray(effectiveInput.remove) && effectiveInput.remove.length === 0,
          authority: witness,
          ...(captured === null ? {} : { projectOwner: witness }) },
      };
      const response = {
        projectId, header: plan.header, changed: plan.upsert, removed: plan.removedRoleIds, eventSeq, requestId,
      };
      commitInput = {
        expectedLedger: copy(activeView.ledger), expectedPolicyRevision, validUntilMs,
        readGuards: [...activeView.readGuards].map(([id, nativeRevision]) => ({ id, nativeRevision })),
        policyChanges: { header: plan.header, upsert: plan.upsert, remove: plan.remove },
        event, receipt: { requestId, digest, operation, at: iso(t), requestCanonical, result: response },
      };
    }, requestId, [], false);
    if (replayed !== null) return replayed;
    return commitPlanned({
      commitOp: 'commitRolePolicy', commitInput, requestId, digest, outcome,
      classify: () => assertRolePolicyRevision(activeView.rolePolicy.header, expectedPolicyRevision, { projectId }),
      replan: () => applyRolePolicyUpdate(effectiveInput, retryContext, { includeOutcome }, true),
    });
  }

  const reviewDigest = value => createHash('sha256').update(canonicalJSON(value)).digest('hex');

  function reviewBinding(task) {
    return {
      criterionSha256: reviewDigest(task.acceptance.criterion),
      assignmentId: task.assignment.id,
      assignmentGeneration: task.assignment.generation,
      holderSessionUuid: task.assignment.holder.sessionUuid,
      runId: task.run?.runId ?? null,
      runSha256: reviewDigest(task.run ?? null),
    };
  }

  function pinnedReviewArtifact(value, artifactRef) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        value.ref !== artifactRef || typeof value.realPath !== 'string' || !isAbsolute(value.realPath) ||
        typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.sha256) ||
        !Number.isSafeInteger(value.bytes) || value.bytes < 0) {
      fail('EVIDENCE_UNVERIFIED', 'A trusted inspector must pin a confined review artifact.');
    }
    return { ref: value.ref, realPath: value.realPath, sha256: value.sha256, bytes: value.bytes };
  }

  function resolveTechnicalReview(task, verification) {
    const ref = verification?.ref;
    if (typeof ref !== 'string' || !ref.startsWith('review:') || ref.length <= 7 || ref.length > 207) {
      fail('VERIFICATION_RECORD_INVALID', 'A same-authority technical review reference is required.');
    }
    const requestId = ref.slice(7);
    const { event, fingerprint } = sqliteCall('getRequestEvent', { requestId });
    if (!event || !fingerprint || fingerprint.requestId !== requestId ||
        fingerprint.projectId !== projectId || fingerprint.operation !== 'technical_review' ||
        fingerprint.target?.kind !== 'task' || fingerprint.target.id !== task.id ||
        fingerprint.eventSeq !== event.seq || fingerprint.actorId !== event.actor?.sessionUuid) {
      fail('VERIFICATION_RECORD_INVALID', 'The reference does not identify this task\'s permanent technical review event.');
    }
    try {
      validateTechnicalReviewEvent({ event, projectId, requestId, digest: fingerprint.digest });
    } catch (cause) {
      if (cause?.code === 'TECHNICAL_REVIEW_BINDING_INVALID') {
        fail('VERIFICATION_RECORD_INVALID', 'The permanent technical review fingerprint is inconsistent.', cause.details);
      }
      throw cause;
    }
    const resolved = resolveTechnicalReviewEvent({
      event, task, verification, projectId,
      authorizeReview({ input, actor }) {
        if (options.retainReviewerDecision) Object.assign(activeView, consumeGrant(
          authorizedGrant(sqliteCall('reviewProof', { record: task.currentTechnicalReview }), reviewRoles, reviewRole)));
        // A retained decision still needs current policy authorization.
        allowed('technical_review', task, input, actor, true);
        return true;
      },
    });
    activeView.consumingReview = true;
    pinnedReviewArtifact(resolved.reviewRecord.artifact, resolved.reviewRecord.artifact.ref);
    return resolved;
  }

  function commentHistory(task) {
    if (!Array.isArray(task.comments)) {
      fail('HISTORY_FIELD_UNAVAILABLE', 'The stored comments are not available as an array.', {
        taskId: task.id, kind: 'comments',
        fieldState: !Object.hasOwn(task, 'comments') ? 'absent' : task.comments === null ? 'null' : 'non-array',
      });
    }
    return task.comments;
  }

  function runHistory(task) {
    if (!Array.isArray(task.runHistory)) {
      fail('HISTORY_FIELD_UNAVAILABLE', 'The stored run history is not available as an array.', {
        taskId: task.id, kind: 'runHistory',
        fieldState: !Object.hasOwn(task, 'runHistory') ? 'absent' : task.runHistory === null ? 'null' : 'non-array',
      });
    }
    return task.runHistory;
  }

  function completeQuestionHistory(task) {
    const comments = commentHistory(task);
    if (comments.some(comment => comment === null || typeof comment !== 'object' || Array.isArray(comment) ||
        !['note', 'question'].includes(comment.kind))) {
      fail('HISTORY_FIELD_UNAVAILABLE', 'The retained comments do not establish complete question history.', {
        taskId: task.id, kind: 'comments', fieldState: 'array', coverage: 'unknown',
      });
    }
    return comments.filter(comment => comment.kind === 'question');
  }

  function currentQuestion(task, id) {
    const question = commentHistory(task).find(comment => comment?.id === id && comment?.kind === 'question');
    if (!question) fail('QUESTION_NOT_FOUND', 'Question not found.', { questionId: id });
    return question;
  }

  const store = {
    getRolePolicy,
    updateRolePolicy(input, context, options) {
      return withMutation(() => applyRolePolicyUpdate(input, context, options), options?.outcomeContext);
    },

    createTask(input, ctx, options) {
      return mutation('create', null, input, ctx, (_, data, c, t) => {
        const id = data.id == null ? `vt-${randomUUID()}` : text(data.id, 'id', 200);
        if (taskEntry(id)) fail('TASK_EXISTS', 'This task ID already exists.');
        const dependencies = validatedDependencies(id, data.dependencies ?? []);
        const priority = data.priority ?? 2;
        if (!Number.isInteger(priority) || priority < 0 || priority > 4) fail('INVALID_INPUT', 'priority must be an integer from 0 to 4.');
        for (const field of ['source', 'nextAction']) {
          if (data[field] != null && (typeof data[field] !== 'string' || data[field].length > 10000)) {
            fail('INVALID_INPUT', field + ' must be a string of at most 10000 characters.', { field });
          }
        }
        if (data.resource != null && (typeof data.resource !== 'string' || !RESOURCE_ID.test(data.resource))) {
          fail('INVALID_INPUT', 'resource must be null or one portable operation ID of 1–128 characters.');
        }
        const task = {
          id, projectId, revision: 1, state: 'open', priority,
          title: text(data.title, 'title'), acceptance: acceptedCriterion(data.acceptance),
          source: data.source ?? `agent:${c.actor.sessionUuid}`,
          role: data.role == null ? null : configuredTaskRole(data.role),
          resource: data.resource ?? null,
          dependencies, assignmentGeneration: 0, assignment: null,
          comments: [], run: null, runHistory: [], lastConfirmed: null, lastVerified: null, evidence: null,
          authorAcceptance: null, blocker: null, nextAction: data.nextAction ?? '',
          createdAt: iso(t), updatedAt: iso(t),
        };
        return { task, ...(task.acceptance.criterion?.type === 'deployment-manifest'
          ? { details: { requestDeploymentPins: originalDeploymentPins(task.acceptance.criterion, projectId) } } : {}) };
      }, options);
    },

    editTask(id, changes, ctx, options) {
      return mutation('edit', id, changes, ctx, (task, data, c, t) => {
        const fields = new Set(['title', 'source', 'priority', 'criterion', 'dependencies', 'blocker', 'nextAction', 'role', 'resource']);
        if (!data || typeof data !== 'object' || Array.isArray(data) ||
            Object.keys(data).some(key => key !== 'reason' && !fields.has(key)) ||
            !Object.keys(data).some(key => fields.has(key))) {
          fail('INVALID_INPUT', 'edit requires one or more supported task fields.');
        }
        if (Object.hasOwn(data, 'role') || Object.hasOwn(data, 'resource')) observedAssignment(task, c);
        const reason = Object.hasOwn(data, 'reason') ? text(data.reason, 'reason') : undefined;
        const updates = {}, changedFields = [];
        const update = (field, value, label = field) => {
          if (task[field] === value ||
              (task[field] !== undefined && canonicalJSON(task[field]) === canonicalJSON(value))) return;
          updates[field] = value;
          changedFields.push(label);
        };
        if (Object.hasOwn(data, 'title')) update('title', text(data.title, 'title'));
        for (const field of ['source', 'nextAction']) {
          if (!Object.hasOwn(data, field)) continue;
          if (typeof data[field] !== 'string' || data[field].length > 10000) {
            fail('INVALID_INPUT', field + ' must be a string of at most 10000 characters.', { field });
          }
          update(field, data[field]);
        }
        if (Object.hasOwn(data, 'priority')) {
          if (!Number.isInteger(data.priority) || data.priority < 0 || data.priority > 4) {
            fail('INVALID_INPUT', 'priority must be an integer from 0 to 4.');
          }
          update('priority', data.priority);
        }
        if (Object.hasOwn(data, 'criterion')) {
          update('acceptance', acceptedCriterion({ ...task.acceptance, criterion: data.criterion }), 'criterion');
        }
        if (Object.hasOwn(data, 'dependencies')) {
          update('dependencies', validatedDependencies(task.id, data.dependencies));
        }
        if (Object.hasOwn(data, 'blocker')) {
          // With no holder to inspect the operation, resolving an external
          // condition restores the system gate. Never erase the run blocker.
          const restoreGate = data.blocker === null && task.assignment === null &&
            hasAdministrativeBlocker(task) && ['unknown', 'failed'].includes(task.run?.state);
          if (data.blocker === null) {
            text(data.reason, 'reason');
            if (!restoreGate && task.run && (['failed', 'unknown'].includes(task.run.state) ||
                (!hasAdministrativeBlocker(task) && ['reconciliation_required', 'operation_failed'].includes(task.blocker) && task.run.state !== 'completed'))) {
              fail('RUN_RECONCILIATION_REQUIRED', 'Reconcile the existing operation before clearing its blocker.');
            }
          } else text(data.blocker, 'blocker');
          update('blocker', restoreGate
            ? task.run.state === 'failed' ? 'operation_failed' : 'reconciliation_required'
            : data.blocker);
          if (restoreGate && !changedFields.includes('blocker')) changedFields.push('blocker');
          if (data.blocker !== null && task.blockerOrigin !== 'administrative') {
            updates.blockerOrigin = 'administrative';
            if (!changedFields.includes('blocker')) changedFields.push('blocker');
          }
        }
        if (Object.hasOwn(data, 'role')) {
          update('role', data.role === null ? null : configuredTaskRole(data.role));
        }
        if (Object.hasOwn(data, 'resource')) {
          if (data.resource !== null && (typeof data.resource !== 'string' || !RESOURCE_ID.test(data.resource))) {
            fail('INVALID_INPUT', 'resource must be null or one portable operation ID of 1–128 characters.');
          }
          update('resource', data.resource);
        }

        const priorDependencies = new Set(dependencyIds(task.dependencies) ?? []);
        const dependencyContractChanged = changedFields.includes('dependencies') &&
          (!dependencyIds(task.dependencies) || updates.dependencies.length !== priorDependencies.size ||
            updates.dependencies.some(dependency => !priorDependencies.has(dependency)));
        const materialFields = changedFields.filter(field => field === 'criterion' || field === 'resource' ||
          (field === 'dependencies' && dependencyContractChanged));
        if (materialFields.length && ['completed', 'awaiting_author', 'cancelled'].includes(task.state)) {
          fail('REOPEN_REQUIRED', 'Reopen this task before changing accepted or terminal work.', { fields: materialFields });
        }
        const candidate = { ...task, ...updates };
        if ((changedFields.includes('role') ||
            ((activeView.rolePolicy.header !== null || roleResources.has(candidate.role)) && changedFields.includes('resource'))) &&
            ['open', 'in_progress', 'waiting', 'blocked'].includes(task.state) &&
            task.assignment && assignmentExpiryMs(task.assignment) > t) {
          const slot = roleAvailability(candidate, task.assignment.holder, t);
          assertRoleAvailable(slot);
        }
        if (changedFields.includes('resource')) {
          if (task.run && !['completed', 'failed'].includes(task.run.state)) {
            fail('RUN_CONFLICT', 'A live or unknown operation must retain its original resource.');
          }
          const occupant = holdsResource(candidate, t) ? resourceOccupant(candidate, t) : null;
          if (occupant) fail('RESOURCE_BUSY', 'Another task holds the new resource.', { resource: candidate.resource, taskId: occupant });
        }

        const invalidatedAcceptance = materialFields.length ? {
          acceptance: copy(task.acceptance),
          currentTechnicalReview: copy(task.currentTechnicalReview ?? null),
          lastVerified: copy(task.lastVerified ?? null), evidence: copy(task.evidence ?? null),
          authorAcceptance: copy(task.authorAcceptance ?? null),
          lastConfirmed: copy(task.lastConfirmed?.action === 'technical_acceptance' ? task.lastConfirmed : null),
        } : null;
        const resourceBefore = task.resource;
        const stateBefore = task.state;
        Object.assign(task, updates);
        if (Object.hasOwn(data, 'blocker') && data.blocker === null) delete task.blockerOrigin;
        if (invalidatedAcceptance) {
          delete task.currentTechnicalReview;
          task.lastVerified = null;
          task.evidence = null;
          task.authorAcceptance = null;
          if (task.lastConfirmed?.action === 'technical_acceptance') task.lastConfirmed = null;
        }
        if (changedFields.includes('blocker') && ['open', 'in_progress', 'waiting', 'blocked'].includes(stateBefore)) {
          if (task.blocker !== null) task.state = 'blocked';
          else if (stateBefore === 'blocked') task.state = task.run?.state === 'running' ? 'waiting'
            : task.assignment ? 'in_progress' : 'open';
        }
        return { task, details: {
          changedFields, ...(reason === undefined ? {} : { reason }),
          ...(invalidatedAcceptance ? { materialFields, invalidatedAcceptance } : {}),
          ...(changedFields.includes('resource') ? { resourceBefore, resourceAfter: task.resource } : {}),
        } };
      }, options);
    },

    cancelTask(id, input, ctx, options) {
      return mutation('cancel', id, input, ctx, (task, data, c, t) => {
        if (['completed', 'cancelled'].includes(task.state)) {
          fail('TASK_FINALIZED', 'A completed or cancelled task must be reopened before cancellation.');
        }
        if (!data || typeof data !== 'object' || Array.isArray(data) ||
            Object.keys(data).some(key => key !== 'reason')) {
          fail('INVALID_INPUT', 'cancel requires a reason.');
        }
        const explanation = text(data.reason, 'reason');
        const assignment = observedAssignment(task, c, false, true);
        // Cancellation blocks resume. Its mandatory reopen clears even a retained holder.
        requireRecoverableHandoff(task);
        const clearAssignment = assignment !== null && !hasUnreconciledRun(task);
        const nextGeneration = clearAssignment ? nextAssignmentGeneration(task) : task.assignmentGeneration;
        const previousAssignment = copy(assignment);
        const previousCancellation = copy(task.cancellation ?? null);
        const assignmentGenerationBefore = task.assignmentGeneration;
        if (clearAssignment) {
          task.assignmentGeneration = nextGeneration;
          task.assignment = null;
        }
        task.state = 'cancelled';
        task.cancellation = { reason: 'not_relevant', explanation, by: copy(c.actor), at: iso(t) };
        return { task, details: {
          reason: 'not_relevant', explanation, previousAssignment, previousCancellation,
          assignmentCleared: clearAssignment,
          assignmentGenerationBefore, assignmentGenerationAfter: task.assignmentGeneration,
          retainedRunId: task.run?.runId ?? null,
        } };
      }, options);
    },

    reopenTask(id, input, ctx, options) {
      return mutation('reopen', id, input, ctx, (task, data, c, t) => {
        if (!['completed', 'cancelled', 'awaiting_author'].includes(task.state)) {
          fail('NOT_REOPENABLE', 'Only completed, cancelled or author-wait work can be reopened.');
        }
        if (!data || typeof data !== 'object' || Array.isArray(data) ||
            Object.keys(data).some(key => !['reason', 'nextAction'].includes(key))) {
          fail('INVALID_INPUT', 'reopen requires a reason and optional nextAction.');
        }
        const reason = text(data.reason, 'reason');
        const suppliedNextAction = Object.hasOwn(data, 'nextAction');
        if (suppliedNextAction && (typeof data.nextAction !== 'string' || data.nextAction.length > 10000)) {
          fail('INVALID_INPUT', 'nextAction must be a string of at most 10000 characters.');
        }
        // Reopen is an authorized end of custody, never a holder action.
        // Do not turn an omitted observation into consent to end an unnamed tenure.
        const explicitNull = c.ownerAuthorization ? c.assignmentId === null : ctx?.assignmentId === null;
        const previousAssignment = copy(observedAssignment(task, c, false, explicitNull));
        requireRecoverableHandoff(task);
        const generation = nextAssignmentGeneration(task);
        const previousCancellation = copy(task.cancellation ?? null);
        const previousAcceptance = {
          currentTechnicalReview: copy(task.currentTechnicalReview ?? null),
          lastVerified: copy(task.lastVerified ?? null), evidence: copy(task.evidence ?? null),
          authorAcceptance: copy(task.authorAcceptance ?? null),
          lastConfirmed: copy(task.lastConfirmed?.action === 'technical_acceptance' ? task.lastConfirmed : null),
        };
        const previousNextAction = task.nextAction;
        const previousRun = copy(task.run ?? null);
        const retainRun = task.run && !['completed', 'failed'].includes(task.run.state);
        if (task.run && !retainRun) {
          runHistory(task).push({ ...copy(task.run), archivedAt: iso(t), reason: 'reopened',
            verification: copy(task.lastVerified ?? null) });
          task.run = null;
        }
        task.assignment = null;
        task.assignmentGeneration = generation;
        task.cancellation = null;
        // The page can bring back the same unanswered submission. Preserve its
        // original verification without reviving an assignment or a run.
        if (restoreWaiting && previousCancellation && task.lastVerified && task.acceptance.requiresAuthorAcceptance) {
          task.state = 'awaiting_author';
        } else {
          delete task.currentTechnicalReview;
          task.lastVerified = null;
          task.evidence = null;
          task.authorAcceptance = null;
          if (task.lastConfirmed?.action === 'technical_acceptance') task.lastConfirmed = null;
          task.state = 'open';
        }
        task.nextAction = suppliedNextAction ? data.nextAction : retainRun
          ? 'Reconcile the existing operation before another start.'
          : 'Address the reopening reason before continuing this task.';
        return { task, details: {
          reason, previousAssignment, previousCancellation, previousAcceptance, previousNextAction, previousRun,
          assignmentGenerationBefore: c.assignmentGeneration, assignmentGenerationAfter: generation,
          retainedRunId: retainRun ? task.run.runId : null,
          archivedRunId: previousRun && !retainRun ? previousRun.runId : null,
        } };
      }, options);
    },

    // Synchronous composed reads share the existing SQLite snapshot and budget.
    // The bridge already rejects async callbacks and writes in a read transaction.
    readSnapshot(read) {
      assertOpen();
      if (typeof read !== 'function') fail('INVALID_INPUT', 'A snapshot requires a synchronous reader.');
      return bridge.readTransaction(read, { operationContext: activeOperationContext });
    },

    getTask(id) { return readTask(id); },

    nextTask(filters = {}, advice = false) {
      // An explicit empty selector is not an omitted one.
      if (filters.role !== undefined) text(filters.role, 'role', 200);
      if (filters.resource !== undefined) text(filters.resource, 'resource', 200);
      if (filters.skip !== undefined) text(filters.skip, 'skip', 200);
      return observeCollectionResult(withView(() => {
        const t = serverNow();
        const result = filters.personal === true ? personalNext(filters, t) : { task: nextTaskInView(filters, t) };
        const items = ordersAt(t);
        if (items.length) {
          const info = result.task ? taskNotice(items, filters.actor, result.task)
            : overview(items, filters.actor, orderedCandidates(filters, t), filters);
          if (info) result.directives = info;
        }
        if (filters.personal && result.selection) {
          const queue = store.personalQueue(filters.actor, t);
          if (queue) result.selection.queue = queue;
        }
        if (advice && filters.personal) observeNext(filters, store, result, items, task => sqliteCall('nextSignals', { task }));
        if (filters.personal === true || advice) return result;
        return result.task && result.directives ? { ...result.task, directives: result.directives } : result.task;
      }));
    },

    getRoleContext(...args) { return observeCollectionResult(getRoleContext(...args)); },

    directives(history = false) {
      assertOpen();
      return observeCollectionResult(sqliteCall('directives', { history }));
    },

    recordDirective(data, actor) {
      assertOpen();
      const caller = actorOf(actor);
      if (hookCache || activeView) fail('STORE_REENTRANT', 'A directive requires its own transaction.');
      if (hookResult(authorize, { action: 'directive', actor: caller, projectId }) !== true)
        fail('NOT_AUTHORIZED', 'A coordinator or worker administrator is required.');
      return sqliteCall('recordDirective', { data, actorId: caller.sessionUuid });
    },

    reviewProof(record) { return sqliteCall('reviewProof', { record }); },
    matchesSubmission(record) { return sqliteCall('matchesSubmission', { record }); },

    personalQueue(actor, at = serverNow()) {
      return actor?.sessionUuid && observeCollectionResult(sqliteCall('personalQueue', { actor, at }));
    },

    handoffs() { return observeCollectionResult(sqliteCall('handoffs')); },

    recordHandoff(id, input, ctx, options) {
      return mutation('handoff', id, input, ctx, (task, data, c, t) => {
        allowed('comment', task, data, c.actor, true);
        const holderAction = ['read', 'link'].includes(data.kind) ||
          holderSessionUuid(task.assignment?.holder) === c.actor.sessionUuid;
        if (holderAction) held(task, c, t);
        else {
          observedAssignment(task, c);
          allowed('reassign', task, data, c.actor, true);
        }
        const { planAddress } = createRequire(import.meta.url)('./workers/handoff.mjs');
        const address = planAddress(task, data, c, {
          deliveries: () => sqliteCall('handoffs'),
          task: key => readTask(key, false),
          event: seq => sqliteCall('events', { afterSeq: seq - 1, limit: 1 }).events[0],
        });
        return { task, details: { address, holderAction, assignmentGenerationBefore: c.assignmentGeneration } };
      }, options);
    },

    commentTask(id, input, ctx, options) {
      return mutation('comment', id, input, ctx, (task, data, c, t) => {
        const kind = data.kind ?? 'note';
        if (!['note', 'question'].includes(kind)) fail('INVALID_INPUT', 'comment kind must be note or question.');
        const comment = {
          id: randomUUID(), kind, text: text(data.text, 'text', 100000), author: c.actor, createdAt: iso(t),
          readBy: [], resolved: kind === 'question' ? false : null, resolution: null,
        };
        commentHistory(task).push(comment);
        return { task, details: { commentId: comment.id, kind,
          requestAssignmentId: c.assignmentId, assignmentGenerationBefore: c.assignmentGeneration ?? null } };
      }, options);
    },

    markQuestionRead(id, questionId, ctx, options) {
      return mutation('question_read', id, { questionId }, ctx, (task, data, c, t) => {
        const question = currentQuestion(task, data.questionId);
        if (!Array.isArray(question.readBy)) {
          fail('HISTORY_FIELD_UNAVAILABLE', 'The stored question read history is not available as an array.', {
            taskId: task.id, kind: 'comments', questionId: question.id, field: 'readBy',
            fieldState: !Object.hasOwn(question, 'readBy') ? 'absent' : question.readBy === null ? 'null' : 'non-array',
          });
        }
        question.readBy = question.readBy.filter(item =>
          typeof item?.sessionUuid !== 'string' || item.sessionUuid.toLowerCase() !== c.actor.sessionUuid);
        question.readBy.push({ sessionUuid: c.actor.sessionUuid, at: iso(t) });
        return { task, details: { questionId: data.questionId,
          requestAssignmentId: c.assignmentId, assignmentGenerationBefore: c.assignmentGeneration ?? null } };
      }, options);
    },

    resolveQuestion(id, questionId, input, ctx, options) {
      return mutation('question_resolve', id, { ...input, questionId }, ctx, (task, data, c, t) => {
        const question = currentQuestion(task, data.questionId);
        if (question.resolved === true) fail('QUESTION_RESOLVED', 'This question has already been resolved.');
        question.resolved = true;
        question.resolution = { text: text(data.resolution, 'resolution', 100000), by: c.actor, at: iso(t) };
        return { task, details: { questionId: data.questionId,
          requestAssignmentId: c.assignmentId, assignmentGenerationBefore: c.assignmentGeneration ?? null } };
      }, options);
    },

    claimTask(id, input = {}, ctx, options) {
      return mutation('claim', id, input, ctx, (task, data, c, t) => {
        if (!['open', 'in_progress', 'waiting', 'blocked'].includes(task.state)) fail('NOT_CLAIMABLE', 'This task is not available for a new assignment.');
        observedAssignment(task, c);
        const assignmentGenerationBefore = task.assignmentGeneration;
        if (data.continueExisting !== undefined && typeof data.continueExisting !== 'boolean') {
          fail('INVALID_INPUT', 'continueExisting must be a boolean.');
        }
        if (data.prepare !== undefined && typeof data.prepare !== 'boolean') fail('INVALID_INPUT', 'prepare must be a boolean.');
        const preparing = data.prepare === true;
        if (preparing) {
          if (data.continueExisting === true) fail('INVALID_INPUT', 'A preparation claim cannot also continue an assignment.');
          allowed('prepare_claim', task, data, c.actor, true);
          if (task.state !== 'open' || task.assignment !== null || task.assignmentGeneration !== 0 ||
              task.run !== null || !Array.isArray(task.runHistory) || task.runHistory.length !== 0 ||
              typeof task.role !== 'string' || typeof task.resource !== 'string' || !task.resource.trim()) {
            fail('PREPARATION_NOT_AVAILABLE', 'Preparation requires a fresh unassigned task with a named role and resource and no operation history.');
          }
        }
        const continuing = liveOwnContinuation(task, data, c.actor, t);
        const preparedContinuation = continuing && task.assignment.preparation === true;
        const runContinuation = continuing && hasUnreconciledRun(task);
        const releasedRunRecovery = task.assignment === null && hasUnreconciledRun(task);
        if (task.assignment) {
          if (continuing) held(task, c, t);
          else {
            const deadline = assignmentExpiryMs(task.assignment);
            if (!Number.isFinite(deadline)) fail('ASSIGNMENT_EXPIRY_UNKNOWN', 'Cannot establish assignment expiry.');
            if (deadline > t) fail('ALREADY_ASSIGNED', 'The task already has an active assignment.');
            fail('ASSIGNMENT_EXPIRED', 'The retained assignment has expired; use takeoverTask with its observed fence, reason and next action.');
          }
        }
        // Preserve the existing blocker refusal for held runs before checking their prerequisites.
        if (continuing && task.run != null && task.blocker &&
            (hasAdministrativeBlocker(task) || task.blocker !== 'reconciliation_required')) {
          fail('TASK_BLOCKED', 'The task has an unresolved blocker.');
        }
        const dependenciesReady = preparing ? false : dependenciesComplete(task);
        if (!dependenciesReady && !preparing && !preparedContinuation && !runContinuation && !releasedRunRecovery) fail('DEPENDENCY_BLOCKED', 'A dependency has not completed.');
        if (task.blocker && (hasAdministrativeBlocker(task) || task.blocker !== 'reconciliation_required')) fail('TASK_BLOCKED', 'The task has an unresolved blocker.');
        const occupant = resourceOccupant(task, t);
        if (occupant) fail('RESOURCE_BUSY', 'Another task holds this named resource.', { resource: task.resource, taskId: occupant });
        // Joining an already held task records one replayable observation. It
        // does not change the assignment, extend its lease or restart its run.
        if (continuing) {
          if (preparedContinuation && dependenciesReady) delete task.assignment.preparation;
          return { task, details: { continued: true, assignmentGenerationBefore,
            ...(preparedContinuation ? { preparation: !dependenciesReady } : {}) } };
        }
        newAssignment(task, c.actor, t, { preparation: preparing });
        task.state = task.blocker === 'reconciliation_required' ? 'blocked' : 'in_progress';
        return { task, details: { assignmentGenerationBefore,
          ...(preparing ? { preparation: true } : {}) } };
      }, options);
    },

    bindResource(id, input, ctx, options) {
      return mutation('bind_resource', id, input, ctx, (task, data, c, t) => {
        activeTask(task);
        held(task, c, t);
        if (!data || typeof data !== 'object' || Array.isArray(data) ||
            Object.keys(data).length !== 1 || !Object.hasOwn(data, 'resource') ||
            typeof data.resource !== 'string' || !RESOURCE_ID.test(data.resource)) {
          fail('INVALID_INPUT', 'resource must be one portable operation ID of 1–128 characters.');
        }
        if (task.resource != null) fail('RESOURCE_ALREADY_BOUND', 'This task already names a resource; binding cannot replace it.');
        if (task.run != null || !Array.isArray(task.runHistory) || task.runHistory.length !== 0) {
          fail('RUN_CONFLICT', 'Binding is allowed only before the first operation; preserve the existing run and history.');
        }
        if (task.state !== 'in_progress') fail('TASK_NOT_IN_PROGRESS', 'Resource binding requires an in-progress task.');
        if (task.blocker) fail('TASK_BLOCKED', 'Resolve the existing blocker before binding a resource.');
        if (!dependenciesComplete(task)) fail('DEPENDENCY_BLOCKED', 'A dependency has not completed.');
        const occupant = resourceOccupant({ ...task, resource: data.resource }, t);
        if (occupant) fail('RESOURCE_BUSY', 'Another task holds this named resource.', { resource: data.resource, taskId: occupant });
        if (activeView.rolePolicy.header !== null || roleResources.has(task.role)) {
          const slot = roleAvailability({ ...task, resource: data.resource }, task.assignment.holder, t);
          assertRoleAvailable(slot);
        }
        task.resource = data.resource;
        return { task, details: { resourceBefore: null, resourceAfter: data.resource,
          assignmentGenerationBefore: c.assignmentGeneration } };
      }, options);
    },

    renewTask(id, input, ctx, options) {
      const outcome = mutation('renew', id, input, ctx, (task, data, c, t) => {
        activeTask(task);
        held(task, c, t);
        const renewalNumber = observedRenewalNumber(task, c.expectedRenewalNumber);
        const progress = text(data.progress, 'progress');
        const evidence = text(data.evidence, 'evidence');
        const nextAction = Object.hasOwn(data, 'nextAction') ? text(data.nextAction, 'nextAction') : undefined;
        // The latest checkpoint survives short-receipt expiry in the assignment.
        task.assignment.renewalNumber = renewalNumber + 1;
        task.assignment.progress = progress;
        task.assignment.evidence = evidence;
        task.assignment.progressRef = { requestId: c.requestId };
        task.assignment.expiresAt = leaseExpiry(task, t);
        task.assignment.renewedAt = iso(t);
        if (nextAction !== undefined) task.nextAction = nextAction;
        return { task };
      }, options);
      return options?.includeOutcome ? withQueue(outcome, () => store.personalQueue(ctx.actor)) : outcome;
    },

    reassignTask(id, input, ctx, options) {
      return mutation('reassign', id, input, ctx, (task, data, c, t) => {
        activeTask(task);
        observedAssignment(task, c, true);
        const reason = text(data.reason, 'reason');
        const recipient = actorOf(data.to);
        allowed('claim', task, {}, recipient);
        const previousAssignment = task.assignment === null ? null : copy(task.assignment);
        newAssignment(task, recipient, t);
        // Preserve the operation, historical launch pins and task state.
        // Reassignment grants no second process start or stop.
        return { task, details: { reason, previousAssignment } };
      }, options);
    },

    transferTask(id, input, ctx, options) {
      return mutation('transfer', id, input, ctx, (task, data, c, t) => {
        activeTask(task);
        held(task, c, t);
        const reason = text(data.reason, 'reason');
        const recipient = actorOf(data.to);
        allowed('claim', task, {}, recipient);
        const previousAssignment = task.assignment === null ? null : copy(task.assignment);
        newAssignment(task, recipient, t);
        return { task, details: { reason, previousAssignment } };
      }, options);
    },

    authorizeLaunchTask(id, input, ctx, options) {
      return mutation('launch', id, input, ctx, (task, data, c, t) => {
        activeTask(task);
        held(task, c, t);
        if (task.run) fail('RUN_CONFLICT', 'Inspect the existing operation; this task already has a run.');
        if (task.blocker) fail('TASK_BLOCKED', 'Resolve the current blocker before admitting a new operation.');
        if (!dependenciesComplete(task)) fail('DEPENDENCY_BLOCKED', 'A dependency has not completed.');
        const reservation = data.reservation;
        if (!reservation || reservation.projectId !== projectId || reservation.taskId !== task.id ||
            reservation.taskRevision !== task.revision || reservation.assignmentId !== task.assignment.id ||
            reservation.initiatingSessionId !== c.actor.sessionUuid || typeof task.resource !== 'string' ||
            reservation.resourceId !== task.resource || reservation.state !== 'reserved') {
          fail('LAUNCH_IDENTITY_MISMATCH', 'The reservation must match this project, task revision, holder and named resource.');
        }
        for (const key of ['runId', 'attemptId', 'commandRef', 'commandDigest', 'shiftVersion', 'receiptRef']) text(reservation[key], key, 1000);
        if (hookResult(verifyLaunch, { task, actor: c.actor, reservation }) !== true) {
          fail('LAUNCH_UNVERIFIED', 'A trusted adapter must verify the reserved operation and approved command before admission.');
        }
        const occupant = resourceOccupant(task, t);
        if (occupant) fail('RESOURCE_BUSY', 'Another task holds this named resource.', { resource: task.resource, taskId: occupant });
        requireRunSuccessor(task);
        // The current dependency fence has passed; this transaction can admit execution.
        delete task.assignment.preparation;
        const grant = { authorized: true, reservationAttached: true, grantId: 'grant-' + randomUUID() };
        for (const key of ['projectId', 'taskId', 'runId', 'attemptId', 'resourceId', 'taskRevision',
          'assignmentId', 'initiatingSessionId', 'commandRef', 'commandDigest', 'shiftVersion', 'receiptRef']) {
          grant[key] = copy(reservation[key]);
        }
        task.run = { ...grant, state: 'uninspected', linkedAt: iso(t), inspection: null,
          instance: copy(reservation.instance ?? {}), launchGrant: grant };
        task.state = 'waiting';
        task.nextAction = 'Inspect the existing reserved operation; its launch outcome may still be unknown.';
        return { task, details: { runId: reservation.runId, grantId: grant.grantId, commandDigest: grant.commandDigest } };
      }, options);
    },

    takeoverTask(id, input, ctx, options) {
      const outcome = mutation('takeover', id, input, ctx, (task, data, c, t) => {
        activeTask(task);
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
          fail('INVALID_INPUT', 'takeover requires a reason and next action.');
        }
        const reason = text(data.reason, 'reason');
        const nextAction = text(data.nextAction, 'nextAction');
        // This retained origin identifies role-join replay; it grants no authority.
        // Fresh validation stays inside mutation, after historical receipt lookup.
        if (Object.hasOwn(data, 'selection')) {
          const selection = data.selection;
          if (Object.keys(data).length !== 3 || !Object.hasOwn(data, 'reason') ||
              !Object.hasOwn(data, 'nextAction') || !selection ||
              typeof selection !== 'object' || Array.isArray(selection) ||
              Object.keys(selection).length !== 1 || !Object.hasOwn(selection, 'kind') ||
              selection.kind !== 'role-join-v1') {
            fail('INVALID_INPUT', 'A marked role takeover requires reason, nextAction and selection: { kind: role-join-v1 }.');
          }
        }
        const assignment = observedAssignment(task, c, true, true);
        const refusal = takeoverLeaseRefusal(assignment, t);
        if (refusal) {
          fail(refusal, refusal === 'ASSIGNMENT_HOLDER_UNKNOWN'
            ? 'Takeover requires a valid session UUID for the previous holder.'
            : 'Takeover requires an assignment expired according to the store clock.');
        }
        const occupant = resourceOccupant(task, t);
        if (occupant) fail('RESOURCE_BUSY', 'Another task holds this named resource.', { resource: task.resource, taskId: occupant });
        const previousAssignment = copy(assignment);
        const previousNextAction = task.nextAction;
        newAssignment(task, c.actor, t);
        task.nextAction = nextAction;
        return { task, details: {
          reason, nextAction, previousAssignment, previousNextAction,
          assignmentGenerationBefore: c.assignmentGeneration,
          assignmentGenerationAfter: task.assignmentGeneration,
        } };
      }, options);
      // The immutable receipt describes the transfer. Replays also need current policy.
      try {
        const info = store.readSnapshot(() => {
          const items = store.directives();
          return items.length && taskNotice(items, ctx.actor, readTask(id));
        });
        if (info) return { ...outcome, directives: info };
      } catch {
        return { ...outcome, directives: { unknown: true, stopped: true, see: 'brief --task' } };
      }
      return outcome;
    },

    releaseTask(id, input, ctx, options) {
      return mutation('release', id, input, ctx, (task, data, c, t) => {
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
          fail('INVALID_INPUT', 'release requires a reason and next action.');
        }
        const reason = text(data.reason, 'reason');
        const nextAction = text(data.nextAction, 'nextAction');
        const evidence = Object.hasOwn(data, 'evidence') ? text(data.evidence, 'evidence') : undefined;
        const assignment = observedAssignment(task, c, true);
        const nextGeneration = nextAssignmentGeneration(task);
        const holderRelease = ['open', 'in_progress', 'waiting', 'blocked'].includes(task.state) &&
          holderSessionUuid(assignment.holder) === c.actor.sessionUuid && assignmentExpiryMs(assignment) > t;
        if (holderRelease) held(task, c, t);
        else allowed('reassign', task, data, c.actor, true, c.ownerAuthorization);
        // Keep the inspection outside the release intent. A retry resolves
        // the original receipt before looking at any new run observation.
        let observation;
        if (!holderRelease && !c.ownerAuthorization && needsFinalReleaseInspection(task, t)) {
          const inspected = options?.releaseInspection;
          if (['completed', 'failed'].includes(inspected?.state)) {
            observation = recordInspection(task, inspected, c, t);
            task.state = task.blocker ? 'blocked' : 'open';
          }
        }
        requireRecoverableHandoff(task);
        const previousAssignment = copy(assignment);
        const previousNextAction = task.nextAction;
        task.assignmentGeneration = nextGeneration;
        task.assignment = null;
        task.nextAction = nextAction;
        // M03 §4: without a live or unknown operation in-progress work returns to open.
        if (!hasUnreconciledRun(task) && task.state === 'in_progress') task.state = 'open';
        return { task, details: {
          reason, nextAction, ...(evidence === undefined ? {} : { evidence }),
          previousAssignment, previousNextAction,
          assignmentGenerationBefore: c.assignmentGeneration,
          assignmentGenerationAfter: task.assignmentGeneration,
          releaseAuthority: holderRelease ? 'holder' : 'coordinator',
          ...(observation && { runId: task.run.runId, inspectedState: observation.state, observation }),
        } };
      }, options);
    },

    waitTask(id, input, ctx, options) {
      return mutation('wait', id, input, ctx, (task, data, c, t) => {
        activeTask(task);
        held(task, c, t);
        const runId = text(data.run?.runId, 'run.runId', 200);
        if (task.resource != null && data.run.resourceId !== task.resource) fail('RESOURCE_MISMATCH', 'The linked operation must use the task resource.');
        if (task.run && task.run.runId !== runId) fail('RUN_CONFLICT', 'The task already references a different operation.');
        const linking = !task.run;
        task.run = task.run ?? { ...copy(data.run), runId, state: 'uninspected', linkedAt: iso(t), inspection: null };
        const observation = data.inspection === undefined ? null : recordInspection(task, data.inspection, c, t);
        task.nextAction = text(data.nextAction, 'nextAction');
        task.state = task.blocker ? 'blocked' : 'waiting';
        // Retain submitted public scalars before release changes ownership.
        // A present nonpublic value stays distinguishable from an omitted field;
        // its body is not retained and cannot be treated as a public retry.
        const details = { runId, released: data.release === true,
          ...(observation === null ? {} : { observation }),
          assignmentGenerationBefore: c.assignmentGeneration, nextAction: data.nextAction,
          requestRunReceiptRefPresent: Object.hasOwn(data.run, 'receiptRef'),
          requestRunReceiptRef: typeof data.run.receiptRef === 'string' ? data.run.receiptRef : null,
          requestReleasePresent: Object.hasOwn(data, 'release'),
          requestRelease: typeof data.release === 'boolean' ? data.release : null };
        if (data.release === true) {
          allowed('wait_release', task, data, c.actor);
          requireRecoverableHandoff(task);
          details.previousAssignment = copy(task.assignment);
          task.assignmentGeneration = nextAssignmentGeneration(task);
          task.assignment = null;
        } else if (linking && hasUnreconciledRun(task)) {
          requireRunSuccessor(task);
        }
        return { task, details };
      }, options);
    },

    resumeTask(id, input, ctx, options) {
      return mutation('resume', id, input, ctx, (task, data, c, t) => {
        activeTask(task);
        held(task, c, t);
        if (!task.run) fail('RUN_REQUIRED', 'The task has no linked operation.');
        const inspection = data.inspection;
        const observation = recordInspection(task, inspection, c, t);
        task.state = task.blocker ? 'blocked' : inspection.state === 'running' ? 'waiting' : 'in_progress';
        if (inspection.state === 'unknown') task.nextAction = 'Reconcile the existing operation; do not start another one.';
        if (inspection.state === 'completed') task.nextAction = 'Verify the existing operation result against the task criterion.';
        return { task, details: { runId: task.run.runId, inspectedState: inspection.state,
          observation, assignmentGenerationBefore: c.assignmentGeneration } };
      }, options);
    },

    reviewTask(id, input, ctx, options) {
      return mutation('technical_review', id, input, ctx, (task, data, c, t) => {
        activeTask(task);
        if (!isManualCriterion(task.acceptance.criterion)) {
          fail('UNSUPPORTED_CRITERION', 'Technical review requires a stored manual or textual criterion.');
        }
        assertManualCriterion(task.acceptance.criterion);
        assertIndependentReviewer(task.acceptance.criterion, c.actor.sessionUuid);
        // A reviewer binds the observed assignment, but need not hold it. Lease,
        // readiness and completion checks remain decisive at fresh finish.
        observedAssignment(task, c, true);
        if (!data || typeof data !== 'object' || Array.isArray(data) ||
            !['accepted', 'rejected'].includes(data.decision)) {
          fail('INVALID_INPUT', 'decision must be accepted or rejected.');
        }
        const rationale = text(data.rationale, 'rationale');
        const artifactRef = text(data.artifactRef, 'artifactRef');
        const inspected = hookResult(inspectReviewEvidence, { task, actor: c.actor, input: data,
          ...(activeView.reviewerSeat && { reviewerSeat: activeView.reviewerSeat }) });
        const artifact = pinnedReviewArtifact(inspected, artifactRef);
        const subject = pinIndependentReviewSubject(task.acceptance.criterion, inspected?.subject);
        const record = {
          schemaVersion: 1, ref: 'review:' + c.requestId, projectId, taskId: task.id,
          requestId: c.requestId, reviewer: copy(c.actor), decision: data.decision, rationale,
          reviewedAt: iso(t), reviewedRevision: task.revision, committedRevision: task.revision + 1,
          ...reviewBinding(task), artifact, ...(subject ? { subject } : {}),
        };
        task.currentTechnicalReview = record;
        return { task, details: { technicalReview: copy(record) } };
      }, options);
    },

    finishTask(id, input, ctx, options) {
      return mutation('finish', id, input, ctx, (task, data, c, t) => {
        held(task, c, t);
        if (['completed', 'awaiting_author'].includes(task.state)) fail('ALREADY_VERIFIED', 'The task already has a technical acceptance result.');
        if (task.blocker) fail('TASK_BLOCKED', 'Reconcile the blocker before finishing.');
        if (task.run && task.run.state !== 'completed') fail('RUN_NOT_COMPLETED', 'The linked operation has not been verified as completed.');
        if (completeQuestionHistory(task).some(question => question.resolved !== true)) fail('OPEN_QUESTIONS', 'Resolve the remaining questions before finishing.');
        if (!dependenciesComplete(task)) fail('DEPENDENCY_BLOCKED', 'A dependency has not completed.');
        const verification = data.verification;
        // Task-local independence requires the authoritative review protocol even
        // with a permissive verifier. Ordinary criteria keep their existing hook.
        const reviewRequired = isManualCriterion(task.acceptance.criterion) &&
          independentReviewPolicy(task.acceptance.criterion) !== null;
        const reviewContext = reviewRequired ||
          (typeof verification?.ref === 'string' && verification.ref.startsWith('review:'))
          ? resolveTechnicalReview(task, verification) : {};
        if (!verification || typeof verification !== 'object' || Array.isArray(verification)
          || hookResult(verifyEvidence, { task, actor: c.actor, verification, ...reviewContext,
            ...(activeView.reviewerSeat && { reviewerSeat: activeView.reviewerSeat }) }) !== true) {
          fail('EVIDENCE_UNVERIFIED', 'A trusted verifier must establish the task criterion and evidence.');
        }
        delete task.assignment.preparation;
        task.lastVerified = { at: iso(t), by: c.actor, verification: copy(verification) };
        task.evidence = verification.ref ?? verification.evidence ?? verification.id ?? null;
        if (task.evidence === null) fail('EVIDENCE_REQUIRED', 'The verification must identify its evidence.');
        task.lastConfirmed = { action: 'technical_acceptance', factualAt: iso(t), observedAt: null,
          recordedAt: iso(t), evidence: task.evidence, runId: task.run?.runId ?? null, by: copy(c.actor) };
        task.authorAcceptance = null;
        // A shown result always waits for the person, also when the task was created without that condition.
        if (data.awaitAuthor === true) task.acceptance.requiresAuthorAcceptance = true;
        task.state = task.acceptance.requiresAuthorAcceptance ? 'awaiting_author' : 'completed';
        task.nextAction = task.acceptance.requiresAuthorAcceptance ? 'Obtain acceptance from the requirement owner.' : '';
        return { task, action: 'technical_acceptance', details: {
          evidence: task.evidence, requiresAuthorAcceptance: task.acceptance.requiresAuthorAcceptance,
          assignmentGenerationBefore: c.assignmentGeneration } };
      }, options);
    },

    recordAuthorAcceptance(id, input, ctx, options) {
      return mutation('author_acceptance', id, input, ctx, (task, data, c, t) => {
        if (!task.acceptance.requiresAuthorAcceptance || !task.lastVerified || task.state !== 'awaiting_author') {
          fail('AUTHOR_ACCEPTANCE_NOT_READY', 'Technical acceptance must precede the required author acceptance.');
        }
        if (!['accepted', 'rejected'].includes(data.decision)) fail('INVALID_INPUT', 'decision must be accepted or rejected.');
        text(data.evidence, 'evidence');
        if (data.decision === 'accepted') {
          // Conditions can change while the technically accepted task awaits its owner.
          // These reads share the mutation snapshot and its native task guards.
          if (task.blocker) fail('TASK_BLOCKED', 'Reconcile the blocker before author acceptance.');
          if (completeQuestionHistory(task).some(question => question.resolved !== true)) fail('OPEN_QUESTIONS', 'Resolve the remaining questions before author acceptance.');
          if (!dependenciesComplete(task)) fail('DEPENDENCY_BLOCKED', 'A dependency has not completed.');
        }
        const handoff = data.decision === 'rejected'
          ? { previousAssignment: copy(task.assignment), previousNextAction: task.nextAction } : {};
        task.authorAcceptance = { decision: data.decision, evidence: data.evidence, by: c.actor, at: iso(t) };
        task.state = data.decision === 'accepted' ? 'completed' : 'open';
        if (data.decision === 'rejected') {
          observedAssignment(task, c);
          const nextGeneration = nextAssignmentGeneration(task);
          if (task.run) {
            if (task.run.state !== 'completed') fail('RUN_NOT_COMPLETED', 'A noncompleted operation cannot be replaced after author review.');
            runHistory(task).push({ ...copy(task.run), archivedAt: iso(t), reason: 'author_rejected', verification: copy(task.lastVerified) });
            task.run = null;
          }
          task.assignmentGeneration = nextGeneration;
          task.assignment = null;
          task.nextAction = data.nextAction === undefined ? 'Address the requirement owner feedback and repeat technical verification.'
            : text(data.nextAction, 'nextAction');
        } else task.nextAction = '';
        // Acceptance can omit assignment conditions; rejection can advance them.
        // Keep the request's actual pair, not the ownership resulting from it.
        return { task, details: { ...handoff, decision: data.decision, evidence: data.evidence,
          requestAssignmentId: c.assignmentId, assignmentGenerationBefore: c.assignmentGeneration ?? null } };
      }, options);
    },

    getRequestEvidence(requestId, options) {
      const evidence = requestEvidence(requestId, options);
      return evidence.receipt === null && evidence.committed === null &&
          requestId !== hookCache?.intent?.requestId
        ? observeCollectionResult(evidence) : evidence;
    },

    getRequest(requestId, options) {
      const receipt = requestReceipt(requestId, options);
      // Nonnull receipts are immutable; this mutation's own replay is checked
      // separately before every plan and again in the retained writer.
      return receipt === null && requestId !== hookCache?.intent?.requestId
        ? observeCollectionResult(receipt) : receipt;
    },

    events({ afterSeq = 0, taskId = null, limit = 100, includeOrigin = false, beforeSeq } = {}) {
      assertOpen();
      if (!Number.isSafeInteger(afterSeq) || afterSeq < 0 || !Number.isInteger(limit) || limit < 1 || limit > 1000) fail('INVALID_INPUT', 'Invalid event cursor or limit.');
      const descending = beforeSeq !== undefined;
      if (descending && (afterSeq !== 0 || typeof taskId !== 'string' || !taskId.trim() ||
          (beforeSeq !== null && (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1)))) {
        fail('INVALID_INPUT', 'A reverse task page requires a task and an exclusive sequence or null.');
      }
      const { events, origin } = sqliteCall('events', { afterSeq, taskId, limit: limit + 1, includeOrigin,
        ...(descending && { beforeSeq }) });
      if (!Array.isArray(events) || events.some((item, index) =>
        !Number.isSafeInteger(item.seq) || item.seq <= afterSeq ||
        (descending && (item.taskId !== taskId || item.seq >= (index ? events[index - 1].seq : beforeSeq ?? Infinity))))) {
        fail('HELPER_PROTOCOL', 'The storage adapter returned an invalid event page.');
      }
      const items = copy(events.slice(0, limit));
      return observeCollectionResult({ items, nextSeq: items.at(-1)?.seq ?? afterSeq, hasMore: events.length > limit,
        ...(includeOrigin === true && { origin }) });
    },

    close() { if (!closed) { bridge.close(); closed = true; } },

  };
  for (const [name, method] of Object.entries(store)) {
    if (name !== 'close' && typeof method === 'function') {
      store[name] = (...args) => inOperation(() => method(...args));
    }
  }
  return store;
}
