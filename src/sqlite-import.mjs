import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { createSqliteClient } from './sqlite-client.mjs';
import { prepareGrowthImport, retainedAssignmentDefect } from './sqlite-growth-import.mjs';
import { createExecutionContext, requireExecutionBudget } from './execution-context.mjs';
import { canonicalJSON, StoreError } from './store.mjs';
import { normalizeRetainedRolePolicyDelta, normalizeRolePolicyHeader } from './role-policy.mjs';

const FORMAT = 'shift.sqlite-export.v1';
const FORMAT_V2 = 'shift.sqlite-export.v2';
const FORMAT_V3 = 'shift.sqlite-export.v3';
const FORMAT_V4 = 'shift.sqlite-export.v4';
const FORMAT_V5 = 'shift.sqlite-export.v5';
const fail = (code, message, details) => { throw new StoreError(code, message, details); };
const digest = value => createHash('sha256').update(value, 'utf8').digest('hex');

function checkOptions({ dbPath, projectId, client }) {
  if (typeof projectId !== 'string' || !projectId.trim() || projectId.length > 200) {
    fail('INVALID_INPUT', 'projectId must be a nonempty string of at most 200 characters.');
  }
  if (!client && (typeof dbPath !== 'string' || !isAbsolute(dbPath))) {
    fail('INVALID_INPUT', 'dbPath must be an absolute path.');
  }
  if (client && typeof client.call !== 'function') {
    fail('INVALID_INPUT', 'The supplied store client must expose call.');
  }
}

function checkSnapshot(snapshot, projectId) {
  if (!snapshot || !Array.isArray(snapshot.tasks) || !Array.isArray(snapshot.resources) ||
      !snapshot.ledger || !Number.isSafeInteger(snapshot.ledger.seq) || snapshot.ledger.seq < 0 ||
      (typeof snapshot.ledger.nativeRevision !== 'string' || !/^-?\d+$/.test(snapshot.ledger.nativeRevision)) ||
      snapshot.tasks.some(entry => !entry?.task || entry.task.projectId !== projectId ||
        !Number.isSafeInteger(entry.task.revision) || entry.task.revision < 1 ||
        !Number.isSafeInteger(entry.task.assignmentGeneration) || entry.task.assignmentGeneration < 0 ||
        (entry.task.assignment != null && (!Number.isSafeInteger(entry.task.assignment.generation) ||
          entry.task.assignment.generation < 0)))) {
    fail('LEGACY_EXPORT_INVALID', 'The legacy snapshot is not a complete matching project snapshot.');
  }
  for (const entry of snapshot.tasks) {
    const defect = retainedAssignmentDefect(entry.task);
    if (defect !== null) fail('LEGACY_EXPORT_INVALID',
      'A retained assignment that no operation could end cannot be imported: ' + defect + '.',
      { field: 'tasks[' + JSON.stringify(entry.task.id) + '].assignment', taskId: entry.task.id });
  }
}

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const sameJSON = (left, right) => canonicalJSON(left) === canonicalJSON(right);

function policyValue(read) {
  try { return read(); }
  catch (cause) {
    fail('LEGACY_EXPORT_INVALID', 'The portable role policy is invalid.', { causeCode: cause?.code ?? null });
  }
}

function eventSubject(event, format) {
  if (event?.subjectKind === 'role_policy') {
    if (format !== FORMAT_V2 || event.taskId !== null) {
      fail('LEGACY_EXPORT_INVALID', 'A role-policy event requires portable v2 and a null task identity.');
    }
    return 'role_policy';
  }
  if ((event?.subjectKind !== undefined && event.subjectKind !== 'task') ||
      typeof event?.taskId !== 'string' || !event.taskId || event.action === 'role_policy_update') {
    fail('LEGACY_EXPORT_INVALID', 'The event subject is unknown or contradicts its task identity.');
  }
  return 'task';
}

function checkedPolicyHeader(value) {
  if (record(value) && Object.hasOwn(value, 'projectOwner')) {
    fail('LEGACY_EXPORT_INVALID', 'Legacy portable formats cannot carry a project-owner header field.');
  }
  const header = policyValue(() => normalizeRolePolicyHeader(value));
  if (!sameJSON(header, value)) {
    fail('LEGACY_EXPORT_INVALID', 'The policy header must retain its complete normalized fields.');
  }
  return header;
}

function checkedPolicyRole(value) {
  const role = policyValue(() => normalizeRetainedRolePolicyDelta({ upsert: [value] }).upsert[0]);
  if (!sameJSON(role, value)) {
    fail('LEGACY_EXPORT_INVALID', 'A portable role must be a complete normalized definition.');
  }
  return role;
}

function checkPortablePolicy(data, projectId, checkBudget) {
  if (data.format === FORMAT) {
    if (Object.hasOwn(data, 'rolePolicy')) {
      fail('LEGACY_EXPORT_INVALID', 'Portable v1 cannot carry or discard role-policy data.');
    }
    return null;
  }
  const policy = data.rolePolicy;
  if (!record(policy) || policy.projectId !== projectId || !Array.isArray(policy.roles)) {
    fail('LEGACY_EXPORT_INVALID', 'Portable v2 requires the complete matching role-policy snapshot.');
  }
  const header = checkedPolicyHeader(policy.header);
  const roles = new Map();
  for (const value of policy.roles) {
    checkBudget();
    const role = checkedPolicyRole(value);
    if (roles.has(role.id)) fail('LEGACY_EXPORT_INVALID', 'The policy catalogue repeats a role identity.');
    roles.set(role.id, role);
  }
  if (roles.size !== (header?.roleCount ?? 0)) {
    fail('LEGACY_EXPORT_INVALID', 'The full policy catalogue does not match its header count.');
  }
  return { header, roles };
}

function checkPolicyReceipt(event, receipt, history, checkBudget) {
  const { request, result } = receipt;
  if (receipt.operation !== 'role_policy_update' || event.action !== 'role_policy_update' ||
      !record(result) || Object.hasOwn(result, 'task') || result.projectId !== event.projectId ||
      !record(request.actor) || !record(event.actor) || !sameJSON(request.actor, event.actor) ||
      typeof receipt.at !== 'string' || receipt.at !== event.at ||
      ['taskId', 'targetId', 'assignmentId', 'assignmentGeneration', 'expectedRevision']
        .some(field => Object.hasOwn(request, field))) {
    fail('LEGACY_EXPORT_INVALID', 'A policy receipt must retain its original non-task subject and actor.');
  }
  const before = history.header?.revision ?? null;
  const next = (before ?? 0) + 1;
  if (request.expectedPolicyRevision !== before || event.beforeRevision !== before ||
      !Number.isSafeInteger(next) || event.afterRevision !== next) {
    fail('LEGACY_EXPORT_INVALID', 'The policy history does not retain its observed revision chain.');
  }
  const header = checkedPolicyHeader(result.header);
  if (header === null) fail('LEGACY_EXPORT_INVALID', 'A policy mutation must establish a positive header.');
  const delta = policyValue(() => normalizeRetainedRolePolicyDelta(request.input));
  const removed = delta.remove.filter(id => history.roles.has(id));
  const added = delta.upsert.filter(role => !history.roles.has(role.id)).length;
  const expectedHeader = {
    revision: next,
    roleCount: history.roles.size + added - removed.length,
    coordinatorSessionUuids: delta.coordinatorSessionUuids ?? history.header?.coordinatorSessionUuids ?? [],
    preparationClaimRoleIds: delta.preparationClaimRoleIds ?? history.header?.preparationClaimRoleIds ?? [],
  };
  if (!Array.isArray(result.changed) || !Array.isArray(result.removed) ||
      !Array.isArray(event.details.changedRoleIds) || !Array.isArray(event.details.removedRoleIds) ||
      !sameJSON(result.changed, delta.upsert) || !sameJSON(result.removed, removed) ||
      !sameJSON(event.details.changedRoleIds, delta.upsert.map(role => role.id)) ||
      !sameJSON(event.details.removedRoleIds, removed) || !sameJSON(header, expectedHeader)) {
    fail('LEGACY_EXPORT_INVALID', 'The policy result, event and original delta disagree.');
  }
  for (const role of delta.upsert) { checkBudget(); history.roles.set(role.id, role); }
  for (const id of removed) { checkBudget(); history.roles.delete(id); }
  history.header = header;
}

function exportReceipt(client, event, projectId, subject) {
  const requestId = event.details?.requestId;
  if (typeof requestId !== 'string' || !requestId) {
    fail('LEGACY_EXPORT_INCOMPLETE', 'An event has no request ID for its original receipt.');
  }
  const { receipt } = client.call('getRequest', { requestId });
  if (!receipt) {
    fail('LEGACY_EXPORT_INCOMPLETE', 'An original event receipt is missing.');
  }
  if (receipt.requestId !== requestId || receipt.request?.projectId !== projectId ||
      receipt.request?.operation !== receipt.operation ||
      receipt.result?.requestId !== requestId || receipt.result?.eventSeq !== event.seq ||
      (subject === 'task' && (receipt.operation === 'role_policy_update' ||
        receipt.result?.task?.id !== event.taskId || receipt.result?.task?.projectId !== projectId ||
        receipt.result?.task?.revision !== event.afterRevision))) {
    fail('LEGACY_EXPORT_INVALID', 'The original receipt does not match its event.');
  }

  let requestCanonical;
  try {
    const projected = canonicalJSON(receipt.request);
    requestCanonical = receipt.requestCanonical ?? projected;
    if (typeof requestCanonical !== 'string' ||
        canonicalJSON(JSON.parse(requestCanonical)) !== projected ||
        digest(requestCanonical) !== receipt.digest) {
      fail('LEGACY_EXPORT_INVALID', 'The original request digest cannot be confirmed.');
    }
  } catch (error) {
    if (error instanceof StoreError && error.code === 'LEGACY_EXPORT_INVALID') throw error;
    fail('LEGACY_EXPORT_INVALID', 'The original request cannot be represented without changing its intent.');
  }
  return { ...receipt, requestCanonical };
}

function checkImport(data, projectId, checkBudget) {
  if (data?.format === FORMAT_V3 || data?.format === FORMAT_V4 || data?.format === FORMAT_V5) {
    // Permanent request evidence remains complete after temporary receipts expire.
    // Validate the new document before constructing or calling a destination.
    prepareGrowthImport(data, { projectId, nowUtc: new Date().toISOString(), error: fail, checkBudget });
    checkBudget();
    return structuredClone(data);
  }
  if (!data || ![FORMAT, FORMAT_V2].includes(data.format) || data.projectId !== projectId) {
    fail('INVALID_INPUT', 'The import must be a matching complete Shift portable export.');
  }
  checkBudget();
  checkSnapshot(data, projectId);
  const policy = checkPortablePolicy(data, projectId, checkBudget);
  if (!Array.isArray(data.events) || !Array.isArray(data.receipts)) {
    fail('LEGACY_EXPORT_INVALID', 'The import must include its complete event and receipt arrays.');
  }
  for (const receipt of data.receipts) {
    checkBudget();
    if (record(receipt) && Object.hasOwn(receipt, 'projectOwner')) {
      fail('LEGACY_EXPORT_INVALID', 'Legacy portable receipt formats cannot carry project-owner evidence.',
        { field: 'receipt.projectOwner' });
    }
  }
  const taskIds = new Set();
  for (const entry of data.tasks) {
    checkBudget();
    const id = entry.task.id;
    if (typeof id !== 'string' || !id || taskIds.has(id) ||
        typeof entry.nativeRevision !== 'string' || !/^-?\d+$/.test(entry.nativeRevision)) {
      fail('LEGACY_EXPORT_INVALID', 'The import contains an invalid or duplicate task identity.');
    }
    taskIds.add(id);
  }
  const resourceIds = new Set();
  for (const entry of data.resources) {
    checkBudget();
    const id = entry?.resourceId;
    if (typeof id !== 'string' || !id || resourceIds.has(id) ||
        entry.record?.resourceId !== id ||
        typeof entry.nativeRevision !== 'string' || !/^-?\d+$/.test(entry.nativeRevision)) {
      fail('LEGACY_EXPORT_INVALID', 'The import contains an invalid or duplicate resource identity.');
    }
    resourceIds.add(id);
  }
  if (data.events.length !== data.ledger.seq || data.receipts.length !== data.ledger.seq) {
    fail('LEGACY_EXPORT_INCOMPLETE', 'The event and receipt history must reach the stored ledger sequence.');
  }
  const receipts = new Map();
  for (const receipt of data.receipts) {
    checkBudget();
    const id = receipt?.requestId;
    if (typeof id !== 'string' || !id || receipts.has(id)) {
      fail('LEGACY_EXPORT_INVALID', 'The import contains an invalid or duplicate request identity.');
    }
    receipts.set(id, receipt);
  }
  const reader = { call(_operation, { requestId }) { return { receipt: receipts.get(requestId) }; } };
  const normalizedReceipts = new Map();
  const latestTaskRevisions = new Map();
  const policyHistory = { header: null, roles: new Map() };
  for (let index = 0; index < data.events.length; index++) {
    checkBudget();
    const event = data.events[index];
    if (event?.seq !== index + 1) {
      fail('LEGACY_EXPORT_INCOMPLETE', 'The imported event history has a sequence gap.');
    }
    const subject = eventSubject(event, data.format);
    if (event.projectId !== projectId || (subject === 'task' && !taskIds.has(event.taskId))) {
      fail('LEGACY_EXPORT_INVALID', 'An imported event names a different project or missing task.');
    }
    const receipt = exportReceipt(reader, event, projectId, subject);
    if (subject === 'task') {
      latestTaskRevisions.set(event.taskId, receipt.result.task.revision);
    } else {
      checkPolicyReceipt(event, receipt, policyHistory, checkBudget);
    }
    normalizedReceipts.set(receipt.requestId, receipt);
    receipts.delete(receipt.requestId);
  }
  if (receipts.size !== 0) {
    fail('LEGACY_EXPORT_INVALID', 'The import contains a receipt without its original event.');
  }
  for (const entry of data.tasks) {
    checkBudget();
    if (entry.task.revision !== latestTaskRevisions.get(entry.task.id)) {
      fail('LEGACY_EXPORT_INVALID', 'An imported task revision does not match its final event receipt.');
    }
  }
  if (policy !== null) {
    if (!sameJSON(policy.header, policyHistory.header) || policy.roles.size !== policyHistory.roles.size) {
      fail('LEGACY_EXPORT_INVALID', 'The current policy does not match its retained event and receipt history.');
    }
    for (const [id, role] of policy.roles) {
      checkBudget();
      if (!policyHistory.roles.has(id) || !sameJSON(role, policyHistory.roles.get(id))) {
        fail('LEGACY_EXPORT_INVALID', 'A current role definition differs from its final retained policy result.');
      }
    }
  }
  // Keep the original format and receipt order: a historical v1 import marker
  // must still describe that exact normalized document after a schema upgrade.
  return structuredClone({ ...data,
    receipts: data.receipts.map(receipt => normalizedReceipts.get(receipt.requestId)),
  });
}

/**
 * Apply the complete portable document through one SQLite transaction.
 * The engine owns the one-time marker and refuses nonempty or changed imports.
 * An injected client remains caller-owned; a constructed client closes once.
 */
export function importStore(options = {}) {
  checkOptions(options);
  const operationContext = createExecutionContext(options);
  requireExecutionBudget(operationContext);
  const { dbPath, projectId, data, client: supplied } = options;
  const normalizedData = checkImport(data, projectId, () => requireExecutionBudget(operationContext));
  requireExecutionBudget(operationContext);
  const client = supplied ?? createSqliteClient({ dbPath, projectId, error: fail });
  let failed = false;
  let primary;
  let result;
  try {
    result = client.call('import', { data: normalizedData }, { operationContext });
    return result;
  } catch (error) {
    failed = true;
    primary = error;
    throw error;
  } finally {
    if (!supplied && typeof client.close === 'function') {
      try { client.close(); }
      catch (cleanupError) {
        if (!failed) {
          try {
            cleanupError.result = result;
            cleanupError.details = { ...(cleanupError.details ?? {}),
              operation: 'import', effect: 'committed', committed: true, ...result };
          } catch { /* Preserve the close error if its metadata cannot be extended. */ }
          throw cleanupError;
        }
        if (primary instanceof Error) primary.cleanupError = cleanupError;
      }
    }
  }
}

/** Explicit JSON-file entry; it never discovers or rewrites the old source. */
export function importStoreFile({ filename, deadlineMs, operationContext: suppliedContext, ...options } = {}) {
  if (typeof filename !== 'string' || !filename) {
    fail('INVALID_INPUT', 'An import filename is required.');
  }
  const operationContext = createExecutionContext({ deadlineMs, operationContext: suppliedContext });
  requireExecutionBudget(operationContext);
  const bytes = readFileSync(filename);
  let data;
  try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch (error) {
    if (error?.code === 'ERR_STRING_TOO_LONG') {
      fail('IMPORT_FILE_TOO_LARGE',
        `The import file is too large for the runtime string limit (${bytes.length} bytes).`,
        { fileSizeBytes: bytes.length, causeCode: error.code });
    }
    if (error?.code === 'ERR_ENCODING_INVALID_ENCODED_DATA' || error instanceof SyntaxError)
      fail('INVALID_INPUT', 'The import file must contain UTF-8 JSON.');
    throw error;
  }
  return importStore({ ...options, data, operationContext });
}
