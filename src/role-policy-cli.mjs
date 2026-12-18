import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { canonicalJson } from './canonical-json.mjs';
import { ShiftError, fail, requireValue } from './errors.mjs';
import { RoleError, isRoleId } from './roles.mjs';
import { normalizeRolePolicyDelta } from './role-policy.mjs';
import { taskStoreOptions, rolePolicyAuthorityRoleIds } from './profile-composition.mjs';
import { requireExecutionBudget } from './execution-context.mjs';
import { isDefiniteTaskRefusal } from './task-operations.mjs';
import { projectCommittedRequest, projectMatchedPolicyCommit } from './task-receipt.mjs';

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const owns = (value, key) => Object.hasOwn(value, key);
const fields = { 'policy-update': 'delta', 'policy-seed': null, create: 'role', update: 'role', retire: 'roleId' };
export const ROLE_POLICY_CLI_OPTIONS = Object.freeze({
  'role policy-update': ['delta', 'policy-revision', 'owner-proof'],
  'role policy-seed': ['policy-revision', 'owner-proof'],
  'role create': ['definition', 'policy-revision', 'owner-proof'],
  'role update': ['definition', 'policy-revision', 'owner-proof'],
  'role retire': ['policy-revision', 'owner-proof'],
});
export const isRolePolicyAction = action => owns(fields, action);

function ownerProofDigest(proof) {
  requireValue(record(proof), 'ROLE_POLICY_INPUT_INVALID', 'ownerProof must be a JSON object.');
  let canonical;
  try { canonical = canonicalJson(proof, { maxBytes: 65536 }); }
  catch (error) {
    if (!(error instanceof ShiftError) || error.code !== 'CANONICAL_JSON_INVALID') throw error;
    fail('ROLE_POLICY_INPUT_INVALID', 'ownerProof must be JSON data within 65536 canonical UTF-8 bytes.');
  }
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function normalizeRolePolicyOperation(action, raw) {
  requireValue(isRolePolicyAction(action) && record(raw), 'ROLE_POLICY_INPUT_INVALID', 'Select one closed role-policy operation.');
  const field = fields[action], keys = ['requestId', 'expectedPolicyRevision', ...(field ? [field] : [])];
  requireValue(Object.keys(raw).every(key => keys.includes(key) || key === 'ownerProof') && keys.every(key => owns(raw, key)),
    'ROLE_POLICY_INPUT_INVALID', 'The role-policy operand contains missing or unsupported fields.');
  requireValue(typeof raw.requestId === 'string' && raw.requestId.trim().length > 0 && raw.requestId.length <= 200,
    'ROLE_POLICY_INPUT_INVALID', 'requestId must be a nonblank string of at most 200 UTF-16 units.');
  requireValue(raw.expectedPolicyRevision === null ||
    (Number.isSafeInteger(raw.expectedPolicyRevision) && raw.expectedPolicyRevision > 0),
  'ROLE_POLICY_REVISION_REQUIRED', 'Supply the observed policy revision, or explicit null for unknown.');
  if (field === 'delta' || field === 'role')
    requireValue(record(raw[field]), 'ROLE_POLICY_INPUT_INVALID', 'The policy delta or full role definition must be an object.');
  if (field === 'roleId') requireValue(isRoleId(raw.roleId), 'ROLE_POLICY_INPUT_INVALID', 'A valid role ID is required.');
  if (owns(raw, 'ownerProof')) ownerProofDigest(raw.ownerProof);
  // Preserve the original full delta, optional-field absence and role defaults.
  // Store validates fresh domain input only after its canonical receipt lookup.
  return { action, ...raw };
}
export function normalizeRolePolicyCLI(action, positional, flags) {
  requireValue(positional.length === (action === 'retire' ? 3 : 2),
    'ROLE_POLICY_INPUT_INVALID', 'Select the policy operation and its documented operands.');
  const revision = flags['policy-revision'];
  requireValue(typeof revision === 'string' && (revision === 'null' || /^[1-9][0-9]*$/.test(revision)),
    'ROLE_POLICY_REVISION_REQUIRED', '--policy-revision must be null or a positive safe integer.');
  let value;
  const field = fields[action];
  if (field === 'delta' || field === 'role') {
    const encoded = flags[field === 'delta' ? 'delta' : 'definition'];
    requireValue(typeof encoded === 'string', 'ROLE_POLICY_INPUT_INVALID', 'The complete JSON operand is required.');
    try { value = JSON.parse(encoded); } catch { fail('ROLE_POLICY_INPUT_INVALID', 'The policy operand must be valid JSON.'); }
  } else if (field === 'roleId') value = positional[2];
  let ownerProof;
  if (owns(flags, 'owner-proof')) {
    requireValue(typeof flags['owner-proof'] === 'string', 'ROLE_POLICY_INPUT_INVALID', '--owner-proof requires a JSON object.');
    try { ownerProof = JSON.parse(flags['owner-proof']); }
    catch { fail('ROLE_POLICY_INPUT_INVALID', '--owner-proof must contain valid JSON.'); }
  }
  return normalizeRolePolicyOperation(action, { requestId: flags['request-id'],
    expectedPolicyRevision: revision === 'null' ? null : Number(revision),
    ...(field ? { [field]: value } : {}),
    ...(owns(flags, 'owner-proof') ? { ownerProof } : {}) });
}

function policyStoreOptions(profile, actor, operationContext) {
  let roleIds = [], authorityError;
  try { roleIds = rolePolicyAuthorityRoleIds(profile); }
  catch (error) {
    if (!(error instanceof ShiftError) || error.code !== 'INVALID_ROLE_POLICY') throw error;
    authorityError = error;
  }
  return { ...taskStoreOptions(profile), initialize: false, operationContext,
    rolePolicyAuthority: { roleIds },
    authorize: ({ action, projectId, actor: acting }) => {
      // Store reconciles canonical receipts before this fresh-operation hook.
      // Invalid current configuration supplies no authority and cannot block replay.
      if (authorityError) throw authorityError;
      return action === 'role_policy_update' && projectId === profile.projectId &&
        acting?.sessionUuid === actor.sessionUuid.toLowerCase();
    },
  };
}
function seedReplayUnavailable(input) {
  fail('REQUEST_REPLAY_UNAVAILABLE', 'The original policy seed shape is unavailable; today\'s catalogue cannot replace it.',
    { requestId: input.requestId, dispatched: false, indeterminate: true });
}
function matchSeedOwnerProof(input, metadata) {
  if (!record(metadata)) seedReplayUnavailable(input);
  let originalDigest = null;
  if (owns(metadata, 'projectOwner')) {
    const original = metadata.projectOwner;
    if (!record(original) || !owns(original, 'proofDigest') ||
        typeof original.proofDigest !== 'string' || original.proofDigest.length !== 64 ||
        !/^[0-9a-f]{64}$/.test(original.proofDigest)) {
      seedReplayUnavailable(input);
    }
    originalDigest = original.proofDigest;
  }
  const suppliedDigest = owns(input, 'ownerProof') ? ownerProofDigest(input.ownerProof) : null;
  requireValue(originalDigest === suppliedDigest, 'REQUEST_ID_CONFLICT',
    'This request ID is bound to a different original owner proof.');
}
function preparePolicySeed(store, input, profile, actor) {
  if (typeof store.getRequestEvidence === 'function') {
    const evidence = store.getRequestEvidence(input.requestId);
    const fingerprint = evidence.receipt?.result ?? evidence.committed;
    if (fingerprint) {
      requireValue(fingerprint.requestId === input.requestId && fingerprint.projectId === profile.projectId &&
        fingerprint.operation === 'role_policy_update' && fingerprint.target?.kind === 'role_policy' &&
        fingerprint.target.id === profile.projectId, 'REQUEST_ID_CONFLICT',
      'This request ID belongs to a different policy intent.');
      const seq = fingerprint.eventSeq;
      if (!Number.isSafeInteger(seq) || seq < 1) seedReplayUnavailable(input);
      const event = store.events({ afterSeq: seq - 1, limit: 1 }).items[0];
      if (event?.seq !== seq || event.projectId !== profile.projectId ||
          event.subjectKind !== 'role_policy' || event.taskId !== null ||
          event.action !== fingerprint.operation || event.details?.requestId !== input.requestId ||
          event.afterRevision !== fingerprint.revision || event.actor?.sessionUuid !== fingerprint.actorId) {
        seedReplayUnavailable(input);
      }
      const originalActor = { sessionUuid: actor.sessionUuid.toLowerCase(),
        name: actor.name, role: actor.role ?? null };
      requireValue(event.beforeRevision === null && isDeepStrictEqual(event.actor, originalActor),
        'REQUEST_ID_CONFLICT', 'This request ID is bound to a different original policy actor or revision.');
      if (typeof event.details.requestSeedCompatible !== 'boolean') seedReplayUnavailable(input);
      requireValue(event.details.requestSeedCompatible, 'REQUEST_ID_CONFLICT',
        'This request ID is not a compatible first full-catalogue policy intent.');
      matchSeedOwnerProof(input, event.details);
      // The public seed has no catalogue operand. The native event proves its
      // original compatible shape without retaining or rebuilding that catalogue.
      return { fingerprint, receipt: evidence.receipt, committed: evidence.committed !== null };
    }
  } else {
    const previous = store.getRequest(input.requestId);
    if (previous !== null) {
      const retained = previous.request;
      requireValue(previous.operation === 'role_policy_update' && retained?.operation === 'role_policy_update' &&
        retained.projectId === profile.projectId && owns(retained, 'expectedPolicyRevision') &&
        retained.expectedPolicyRevision === null && record(retained.input) &&
        Object.keys(retained.input).every(key => key === 'upsert' || key === 'remove') &&
        Array.isArray(retained.input.upsert) && Array.isArray(retained.input.remove) && retained.input.remove.length === 0,
      'REQUEST_ID_CONFLICT', 'This request ID is not a compatible first full-catalogue policy intent.');
      matchSeedOwnerProof(input, retained);
      // Only a genuine legacy receipt supplies its original body to Store.
      return { deltaInput: retained.input };
    }
  }
  requireValue(store.getRolePolicy({ roleIds: [] }).header === null, 'ROLE_POLICY_ALREADY_INITIALIZED',
    'An existing policy header, including an empty catalogue, cannot be seeded again.');
  return { deltaInput: normalizeRolePolicyDelta({
    upsert: profile.roles === undefined ? [] : profile.roles, remove: [],
  }) };
}
function policyDelta(store, input, profile) {
  // Owner controls use this same Store entry, including bootstrap before a header
  // exists. Store owns their exclusive shape, replay and trusted setup checks.
  if (input.action === 'policy-update' && owns(input.delta, 'projectOwner')) return input.delta;
  // An expired request lookup must not bypass the mutation's canonical digest
  // comparison. Explicit policy input proceeds to Store even when its journal
  // entry exists; only an actually new intent needs the seed-presence guard.
  const evidence = typeof store.getRequestEvidence === 'function'
    ? store.getRequestEvidence(input.requestId) : { receipt: store.getRequest(input.requestId), committed: null };
  if (evidence.receipt === null && evidence.committed === null)
    requireValue(store.getRolePolicy({ roleIds: [] }).header !== null,
    'ROLE_POLICY_SEED_REQUIRED', 'Explicitly seed the complete selected profile catalogue before a fresh partial update.');
  if (input.action === 'policy-update') return input.delta;
  if (input.action === 'retire') return { remove: [input.roleId] };
  return { upsert: [input.role] };
}
function policyResultFacts(result) {
  return owns(result, 'target') ? result.result : {
    policyRevision: result.header.revision, roleCount: result.header.roleCount,
    changedCount: result.changed.length, removedCount: result.removed.length,
  };
}
function facts(outcome) {
  const policy = policyResultFacts(outcome.result);
  return { projectId: outcome.result.projectId, requestId: outcome.result.requestId,
    eventSeq: outcome.result.eventSeq, policyRevision: policy.policyRevision,
    roleCount: policy.roleCount, committed: true, replayed: outcome.replayed };
}
function committedPolicyFacts(evidence) {
  return { projectId: evidence.committed.projectId, requestId: evidence.requestId,
    revision: evidence.committed.revision, eventSeq: evidence.committed.eventSeq,
    currentRevision: evidence.currentRevision, committed: true, replayed: false,
    effect: 'committed', retryable: false };
}
function errorCode(error, StoreError) {
  return (error instanceof ShiftError || error instanceof RoleError || (StoreError && error instanceof StoreError)) &&
    typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{0,95}$/.test(error.code)
    ? error.code : 'ROLE_POLICY_OPERATION_FAILED';
}
export function rolePolicyFailure(error, { profile, input, outcome, committed, dispatched = false,
  closeFailed = false, closeOnly = false, detail, StoreError } = {}, fits) {
  const code = errorCode(error, StoreError);
  const value = { ok: false,
    ...(outcome ? facts(outcome) : committed ? committedPolicyFacts(committed) : {
      ...(profile ? { projectId: profile.projectId } : {}),
      ...(input ? { requestId: input.requestId } : {}),
    }),
    ...(!outcome && !committed ? { effect: code === 'ALREADY_COMMITTED' || error?.details?.indeterminate === true
      ? 'unknown' : !dispatched || isDefiniteTaskRefusal(error) ? 'absent' : 'unknown' } : {}),
    ...(detail ? { detail } : {}),
    ...(closeFailed && !closeOnly ? { cleanupFailed: true } : {}),
    error: { code: outcome ? closeOnly ? 'STORE_CLOSE_FAILED' : 'RESULT_COMMITTED_OUTPUT_FAILED' : code,
      ...(outcome && !closeOnly ? { causeCode: code } : {}),
      ...(committed?.currentRevisionError ? { currentRevisionError: committed.currentRevisionError } : {}) },
  };
  if (!fits(value) && !outcome && !committed) {
    delete value.projectId; delete value.requestId;
  }
  requireValue(fits(value), 'ROLE_POLICY_OUTPUT_TOO_LARGE', 'The complete policy receipt cannot fit the reply.');
  return value;
}
function admitReceipt(profile, input, fits) {
  const receipt = { projectId: profile.projectId, requestId: input.requestId,
    eventSeq: Number.MAX_SAFE_INTEGER, policyRevision: Number.MAX_SAFE_INTEGER,
    roleCount: Number.MAX_SAFE_INTEGER, committed: true, replayed: false,
    detail: 'details:00000000-0000-4000-8000-000000000000' };
  requireValue(fits({ ok: false, ...receipt, cleanupFailed: true,
    error: { code: 'RESULT_COMMITTED_OUTPUT_FAILED', causeCode: 'X'.repeat(96) } }) &&
    fits({ ok: true, kind: 'role-policy', ...receipt, changedCount: 1000, removedCount: 1000, shortened: true }),
  'ROLE_POLICY_OUTPUT_TOO_LARGE', 'These complete project/request identities cannot fit a policy recovery reply.');
}
function validateOutcome(received, profile, input, actor) {
  const result = received?.result;
  const count = value => Number.isSafeInteger(value) && value >= 0;
  const revision = value => Number.isSafeInteger(value) && value > 0;
  const short = record(result) && owns(result, 'target');
  const shapeValid = short
    ? record(result.target) && result.target.kind === 'role_policy' && result.target.id === profile.projectId &&
      result.operation === 'role_policy_update' && result.actorId === actor.sessionUuid.toLowerCase() && record(result.result) &&
      revision(result.revision) && result.result.policyRevision === result.revision &&
      count(result.result.roleCount) && count(result.result.changedCount) && count(result.result.removedCount)
    : record(result?.header) && revision(result.header.revision) && count(result.header.roleCount) &&
      Array.isArray(result.changed) && Array.isArray(result.removed);
  requireValue(record(result) && result.projectId === profile.projectId && result.requestId === input.requestId &&
    typeof received.replayed === 'boolean' && revision(result.eventSeq) && shapeValid,
  'ROLE_POLICY_RESULT_INVALID', 'Store did not return a complete policy receipt.');
}

/** Shared policy caller; one acquired Store and one close, no domain transition duplication. */
export async function runRolePolicyCaller(profile, input, actor, {
  operationContext, openStore, writerFactory, fits, afterResult = () => {},
}) {
  let connection, outcome, committed, failure, output, detail, StoreError;
  let dispatched = false, seedIntentMatched = false, closeFailed = false, closeOnly = false;
  try {
    requireExecutionBudget(operationContext);
    admitReceipt(profile, input, fits);
    requireExecutionBudget(operationContext);
    ({ StoreError } = await import('./store.mjs'));
    requireExecutionBudget(operationContext);
    const storeOptions = policyStoreOptions(profile, actor, operationContext);
    if (input.action === 'policy-seed') requireValue(input.expectedPolicyRevision === null,
      'ROLE_POLICY_REVISION_REQUIRED', 'First seed requires explicit null revision.');
    connection = await openStore(storeOptions);
    requireExecutionBudget(operationContext);
    const seed = input.action === 'policy-seed'
      ? preparePolicySeed(connection, input, profile, actor) : null;
    let received;
    if (seed?.fingerprint) {
      seedIntentMatched = true;
      if (seed.committed) {
        // Preserve the validated original commit before a follow-up lookup can fail.
        committed = projectMatchedPolicyCommit(seed.fingerprint, {
          requestId: input.requestId, projectId: profile.projectId,
          actorId: actor.sessionUuid.toLowerCase(), targetId: profile.projectId,
        });
        requireValue(committed, 'ROLE_POLICY_RESULT_INVALID',
          'Store did not return complete policy journal evidence.');
        // Use the existing native expiry envelope only after complete matching.
        connection.getRequest(input.requestId, { expectedDigest: seed.fingerprint.digest });
        seedReplayUnavailable(input);
      }
      received = { result: seed.receipt.result, replayed: true };
    } else {
      const deltaInput = seed ? seed.deltaInput : policyDelta(connection, input, profile);
      requireExecutionBudget(operationContext);
      dispatched = true;
      received = connection.updateRolePolicy(deltaInput, { actor, requestId: input.requestId,
        expectedPolicyRevision: input.expectedPolicyRevision,
        ...(owns(input, 'ownerProof') ? { ownerProof: input.ownerProof } : {}) }, { includeOutcome: true });
    }
    validateOutcome(received, profile, input, actor);
    outcome = received;
    afterResult();
    const full = { ok: true, kind: 'role-policy', ...outcome.result,
      ...(owns(outcome.result, 'target') ? facts(outcome) : { committed: true, replayed: outcome.replayed }) };
    if (fits(full)) output = full;
    else {
      requireExecutionBudget(operationContext);
      detail = writerFactory(profile, { operationContext })(full);
      requireValue(typeof detail === 'string' && /^details:[0-9a-f-]{36}$/.test(detail),
        'ROLE_POLICY_OUTPUT_UNAVAILABLE', 'The scoped detail writer did not return a complete detail reference.');
      const policy = policyResultFacts(outcome.result);
      output = { ok: true, kind: 'role-policy', ...facts(outcome), detail,
        changedCount: policy.changedCount, removedCount: policy.removedCount, shortened: true };
      requireValue(fits(output), 'ROLE_POLICY_OUTPUT_TOO_LARGE', 'The policy detail receipt cannot fit the reply.');
    }
  } catch (error) {
    failure = error;
    // Native dispatch compares canonical input; seed replay instead proves all
    // its public operands from the same immutable event. An ID lookup alone
    // never enables committed projection.
    if (dispatched || seedIntentMatched) {
      const nativeEvidence = projectCommittedRequest(error, {
        requestId: input.requestId, projectId: profile.projectId, actorId: actor.sessionUuid.toLowerCase(),
        targetKind: 'role_policy', targetId: profile.projectId, operation: 'role_policy_update',
      }, StoreError);
      if (nativeEvidence && (!committed ||
          isDeepStrictEqual(nativeEvidence.committed, committed.committed))) committed = nativeEvidence;
    }
  }
  finally {
    try { connection?.close(); }
    catch (error) {
      closeFailed = true;
      if (!failure) { failure = error; closeOnly = true; }
    }
  }
  return failure ? rolePolicyFailure(failure, {
    profile, input, outcome, committed, dispatched, closeFailed, closeOnly, detail, StoreError,
  }, fits) : output;
}
