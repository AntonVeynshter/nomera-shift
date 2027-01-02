import { createRequire } from 'node:module';
import { requireValue } from './errors.mjs';
import { requireExecutionBudget } from './execution-context.mjs';
import * as foundation from './profile.mjs';

// One composition boundary owns domain dependencies. Node 24's synchronous
// ESM require runs only for the requested capability; importing the foundation
// or this facade does not load a store, dispatcher, helper or optional provider.
const require = createRequire(import.meta.url);
// Retain only lazy module namespaces; every call still validates its fresh profile.
// Node already retains these modules. Avoid resolving them again for each request.
let roleModule, manualReviewModule;
const SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Projects explicitly choose their administration roles; omission grants none.
export function rolePolicyAuthorityRoleIds(profile) {
  const { isRoleId } = roleModule ??= require('./roles.mjs');
  const ids = profile.policy?.rolePolicyAuthorityRoleIds === undefined
    ? [] : profile.policy.rolePolicyAuthorityRoleIds;
  requireValue(Array.isArray(ids) && ids.length <= 256 && ids.every(isRoleId) &&
    new Set(ids).size === ids.length, 'INVALID_ROLE_POLICY',
  'policy.rolePolicyAuthorityRoleIds must contain at most 256 distinct role IDs.');
  return [...ids];
}

// A project allowlist limits coordinator transitions. A declared session UUID
// is attribution within the trusted local client, not separate authentication.
export function validateRoleProfile(profile) {
  const { isRoleId, validateRoleRegistry } = roleModule ??= require('./roles.mjs');
  const roles = validateRoleRegistry(profile.roles);
  const rawIds = profile.policy?.coordinatorSessionUuids === undefined ? [] : profile.policy.coordinatorSessionUuids;
  requireValue(Array.isArray(rawIds) && rawIds.length <= 256 &&
    rawIds.every(value => typeof value === 'string' && SESSION_UUID.test(value)),
  'INVALID_ROLE_POLICY', 'policy.coordinatorSessionUuids must be an array of at most 256 session UUIDs.');
  const coordinatorSessionUuids = rawIds.map(value => value.toLowerCase());
  requireValue(new Set(coordinatorSessionUuids).size === coordinatorSessionUuids.length,
    'INVALID_ROLE_POLICY', 'Coordinator session UUIDs must be unique.');
  const preparationClaimRoleIds = profile.policy?.preparationClaimRoleIds === undefined
    ? [] : profile.policy.preparationClaimRoleIds;
  requireValue(Array.isArray(preparationClaimRoleIds) && preparationClaimRoleIds.length <= 256 &&
    preparationClaimRoleIds.every(isRoleId) && new Set(preparationClaimRoleIds).size === preparationClaimRoleIds.length,
  'INVALID_ROLE_POLICY', 'policy.preparationClaimRoleIds must contain at most 256 distinct role IDs.');
  // A removed role may remain listed without granting fresh admission. Keeping
  // the profile loadable also preserves historical request replay.
  return { roles, coordinatorSessionUuids, preparationClaimRoleIds: [...preparationClaimRoleIds],
    rolePolicyAuthorityRoleIds: rolePolicyAuthorityRoleIds(profile) };
}

export const diagnosticServices = Object.freeze({
  validateSourceReadProfile: profile => require('./source-read.mjs').validateSourceReadProfile(profile),
  validateOutboxProfile: profile => require('./outbox.mjs').validateOutboxProfile(profile),
  privateSourceReason: (...args) => require('./source-policy.mjs').privateSourceReason(...args),
  resolveSourceDeniedPaths: (...args) => require('./source-policy.mjs').resolveSourceDeniedPaths(...args),
});

const services = Object.freeze({
  prepareProfile(profile, { capability, validateCapabilityProfiles, operationContext }) {
    const phase = invoke => {
      requireExecutionBudget(operationContext);
      const result = invoke();
      requireExecutionBudget(operationContext);
      return result;
    };
    // Profile admission validates only the selected capability's configuration.
    let loaded = profile;
    if (!validateCapabilityProfiles) return loaded;
    if (capability === 'source') {
      phase(() => require('./source-read.mjs').validateSourceReadProfile(loaded));
    } else if (capability === 'outbox') {
      phase(() => require('./outbox.mjs').validateOutboxProfile(loaded));
    } else if (capability === 'task' || capability === 'roles') {
      const roles = phase(() => validateRoleProfile(loaded));
      loaded = { ...loaded, roles: roles.roles, policy: { ...(loaded.policy ?? {}),
        coordinatorSessionUuids: roles.coordinatorSessionUuids,
        preparationClaimRoleIds: roles.preparationClaimRoleIds,
        rolePolicyAuthorityRoleIds: roles.rolePolicyAuthorityRoleIds } };
      if (capability === 'task') {
        const ids = phase(() => (manualReviewModule ??= require('./manual-review-policy.mjs')).normalizeManualReviewerSessionIds(loaded.acceptance?.manualReviewerSessionIds));
        manualReviewModule.manualReviewerRoles(loaded.acceptance?.manualReviewerRoleIds);
        manualReviewModule.reviewSettings(loaded.acceptance);
        if (loaded.acceptance?.manualReviewerSessionIds !== undefined)
          loaded = { ...loaded, acceptance: { ...loaded.acceptance, manualReviewerSessionIds: ids } };
      }
    } else {
      requireValue(['doctor', 'game', 'census', 'usage', 'artifacts', 'delivery', 'deployment', 'command'].includes(capability),
        'PROFILE_CAPABILITY_INVALID', 'The requested profile capability is unsupported.');
    }
    return loaded;
  },
});

// Preserve foundation provenance and exact argument admission.
export function trustedProjectOwnerSetup(...args) {
  return foundation.trustedProjectOwnerSetup(...args);
}

export function loadProject(projectPath, options = {}, runtime) {
  return foundation.loadProject(projectPath, options, runtime, services);
}
export function discoverProject(cwd, explicitProject, options = {}, runtime) {
  return foundation.discoverProject(cwd, explicitProject, options, runtime, services);
}
export function initializeProject(projectPath, options = {}, runtime) {
  return foundation.initializeProject(projectPath, options, runtime, services);
}
export function initializeSourceProject(projectPath, options = {}, runtime) {
  return foundation.initializeSourceProject(projectPath, options, runtime, services);
}
// Keep temporary-detail storage lazy even when a read-only caller requests
// task options. The native activity hook supplies its original context and
// bounded batch; a constructor may invoke it before a Store handle exists.
export function taskStoreOptions(profile) {
  return { ...foundation.taskStoreOptions(profile),
    ...(profile.acceptance?.authorSessionIds?.length && { authorSessionIds: profile.acceptance.authorSessionIds }),
    ...(profile.acceptance?.retainReviewerDecision === true && { retainReviewerDecision: true }),
    ...(profile.acceptance?.manualReviewerRoleIds !== undefined &&
      { manualReviewerRoleIds: profile.acceptance.manualReviewerRoleIds }),
    cleanupDetails: options => require('./detail-retention.mjs').cleanupDetails(profile, options) };
}
