import fs from 'node:fs';
import path from 'node:path';
import { createHash, createPublicKey, randomUUID } from 'node:crypto';
import { gameFile } from './workers/game-diagnostics.mjs';
import { ShiftError, fail, requireValue } from './errors.mjs';
import { checkPathIdentities, ensurePrivateDirectory, isWithin, noSymlinkPath, readJsonFile, readJsonSnapshot, writeJsonFile } from './paths.mjs';
import { createExecutionContext, requireExecutionBudget } from './execution-context.mjs';

const PROFILE_RELATIVE = path.join('.nomera-shift', 'profile.json');
const PROFILE_BYTES = 65536;
const profileContexts = new WeakMap();
const OWNER_SETUP_FIELDS = Object.freeze(['ownerId', 'publicKey', 'registrarActorId']);
const contextFor = (options, runtime) => createExecutionContext(runtime === undefined ? options : runtime);
function observe(context, invoke) {
  requireExecutionBudget(context);
  const result = invoke();
  requireExecutionBudget(context);
  return result;
}

// Only parsed configuration and the selected service's ordinary result reach
// this function. Freezing gives each caller one stable loaded snapshot.
function freezeSnapshot(value) {
  const pending = [value], seen = new Set();
  while (pending.length) {
    const current = pending.pop();
    if (current === null || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);
    for (const child of Object.values(current)) pending.push(child);
    Object.freeze(current);
  }
  return value;
}

// The optional G setting is pure configuration. Keep native transport defaults
// and activation at the Store boundary; profile loading only checks its shape.
function validateWriteAdmission(value) {
  if (value === undefined) return value;
  requireValue(value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => ['strategy', 'transport'].includes(key)) && value.strategy === 'g',
  'INVALID_INPUT', 'storage.writeAdmission must select strategy g and its transport.');
  const transport = value.transport;
  requireValue(transport !== null && typeof transport === 'object' && !Array.isArray(transport) &&
    Object.keys(transport).every(key => ['endpoint', 'scope', 'queueDirectory', 'markerPath', 'launch'].includes(key)),
  'INVALID_INPUT', 'storage.writeAdmission.transport contains unsupported configuration.');
  for (const key of ['endpoint', 'scope', 'queueDirectory', 'markerPath']) {
    requireValue(typeof transport[key] === 'string' && transport[key].length > 0 && !transport[key].includes('\0'),
      'INVALID_INPUT', 'storage.writeAdmission.transport.' + key + ' must be a nonempty string without NUL.');
  }
  requireValue(Buffer.byteLength(transport.scope, 'utf8') <= 1024 && transport.scope.isWellFormed(),
    'INVALID_INPUT', 'storage.writeAdmission.transport.scope must be well-formed and at most 1024 UTF-8 bytes.');
  requireValue(transport.launch === undefined || typeof transport.launch === 'boolean',
    'INVALID_INPUT', 'storage.writeAdmission.transport.launch must be boolean when supplied.');
  return value;
}

function normalizedId(value) {
  requireValue(typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}(?![\s\S])/.test(value),
    'INVALID_PROJECT_ID', 'A project ID must be 1–96 ASCII letters, digits, dot, underscore, colon or dash.');
  return value;
}

// A confirmed rename remains known if later loading, cleanup or the shared
// deadline fails. The caller must reconcile this profile rather than initialize again.
function afterPublication(publication, config, finish) {
  try {
    if (publication.warning || publication.cleanupErrors?.length) {
      const warning = publication.warning;
      throw new ShiftError(warning?.code ?? 'PROFILE_INITIALIZED_WITH_WARNING',
        warning?.message ?? 'The profile was published but its cleanup needs reconciliation.');
    }
    return finish();
  } catch (cause) {
    const error = cause instanceof Error ? cause
      : new ShiftError('PROFILE_POST_PUBLICATION_FAILED', 'The profile was published before a later phase failed.');
    if (error !== cause) error.cause = cause;
    const result = { profileFile: publication.file, projectId: config.projectId,
      ...(config.kind === undefined ? {} : { kind: config.kind }), publication };
    const details = { ...(error.details ?? {}), effect: 'committed', published: true, ...result };
    try {
      error.result = result;
      error.details = details;
    } catch {
      // Keep the known publication even when the primary error cannot carry it.
      // Plain I/O errors remain plain: their private message is not a trusted diagnostic.
      const carrier = error instanceof ShiftError
        ? new ShiftError(error.code, error.message, details)
        : new Error('The project profile was published, but final initialization failed.');
      Object.defineProperty(carrier, 'cause', { value: error, writable: true, configurable: true });
      if (error.code !== undefined) carrier.code = error.code;
      carrier.result = result;
      carrier.details = details;
      throw carrier;
    }
    throw error;
  }
}

// New task projects can start with a role catalogue. The only grant is manual review
// by a live holder of the reviewer role. No identities are implied.
function initialRoles(team) {
  if (team === undefined) return undefined;
  requireValue(team === 'standard', 'ARGUMENT_INVALID', 'The only supported team template is standard.');
  return [
    { id: 'coordinator', title: 'Coordinator', confirmationIntervalMs: 30 * 60_000,
      instructions: 'Organizer scheduled task: run once every 30 minutes. Read current assignments and recent progress. Check priorities with the project owner, resolve dependencies and assign available work within your authority. Record the next step on the relevant task and end the session.' },
    { id: 'developer', title: 'Developer', instructions: 'Implement changes and record the result, evidence and next step.' },
    { id: 'reviewer', title: 'Reviewer', instructions: 'Independently check proposed changes against their acceptance criteria. Hold a live reviewer assignment while you review and until the task holder has finished. You cannot review a task you hold.' },
    { id: 'tester', title: 'Tester', instructions: 'Test changes in the target environment and record reproducible failures.' },
    { id: 'integrator', title: 'Integrator', instructions: 'Combine approved changes and verify the resulting build.' },
    { id: 'auditor', title: 'Auditor', confirmationIntervalMs: 60 * 60_000,
      instructions: 'Auditor scheduled task: run once an hour, independently of the Coordinator. Use read-only access to find avoidable waits, duplicate work and redundant checks. Report new findings and a concrete simplification directly to the project owner. Leave the project unchanged and end the session.' },
  ];
}

export function initializeProject(projectPath, options = {}, runtime, services = {}) {
  const context = contextFor(options, runtime);
  const { id = 'project-' + randomUUID(), artifactRoots = ['.'], runnerModule } = options;
  const root = observe(context, () => fs.realpathSync.native(path.resolve(projectPath)));
  requireValue(observe(context, () => fs.statSync(root)).isDirectory(), 'PROJECT_NOT_DIRECTORY', 'The project path is not a directory.');
  const profileFile = path.join(root, PROFILE_RELATIVE);
  const existingMessage = 'A profile already exists; initialization will not replace it.';
  try {
    observe(context, () => fs.lstatSync(profileFile));
    fail('PROJECT_ALREADY_INITIALIZED', existingMessage);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  normalizedId(id);
  const roles = initialRoles(options.team);
  requireValue(Array.isArray(artifactRoots) && artifactRoots.length >= 1 && artifactRoots.length <= 32,
    'ARTIFACT_ROOTS_INVALID', 'Configure between one and 32 artifact roots.');
  for (const artifactRoot of artifactRoots) {
    requireValue(typeof artifactRoot === 'string' && artifactRoot.length > 0, 'ARTIFACT_ROOTS_INVALID', 'Artifact roots must be paths.');
    const real = observe(context, () => fs.realpathSync.native(path.resolve(root, artifactRoot)));
    requireValue(observe(context, () => fs.statSync(real)).isDirectory(), 'ARTIFACT_ROOTS_INVALID', 'Each artifact root must exist and be a directory.');
  }
  ensurePrivateDirectory(root, '.nomera-shift', { operationContext: context });
  // New authorities use the in-process SQLite store.
  const profile = {
    schemaVersion: 1, projectId: id,
    storage: { adapter: 'sqlite', file: 'coordination.sqlite' },
    artifactRoots,
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    policy: { allowWaitRelease: false },
  };
  if (roles) {
    profile.roles = roles;
    // Review needs a live reviewer assignment and never admits the task holder.
    profile.acceptance.manualReviewerRoleIds = ['reviewer'];
  }
  if (runnerModule) profile.runner = { module: runnerModule };
  let publication;
  try { publication = writeJsonFile(profileFile, profile, { root, immutable: true, maxBytes: PROFILE_BYTES, operationContext: context }); }
  catch (error) {
    if (error.code === 'EEXIST') fail('PROJECT_ALREADY_INITIALIZED', existingMessage, error.details);
    throw error;
  }
  return afterPublication(publication, profile, () => loadSelectedProject(root, {}, true, services, context));
}

export function initializeSourceProject(projectPath, options = {}, runtime, services = {}) {
  const inputMessage = 'Source-only initialization needs an explicit directory and only an optional id.';
  requireValue(typeof projectPath === 'string' && projectPath.length > 0 && !projectPath.includes('\0'),
    'SOURCE_ONLY_INIT_INPUT_INVALID', inputMessage);
  requireValue(options !== null && typeof options === 'object' && !Array.isArray(options) &&
    Object.keys(options).every(key => ['id', 'deadlineMs', 'operationContext'].includes(key)),
  'SOURCE_ONLY_INIT_INPUT_INVALID', inputMessage);
  const context = contextFor(options, runtime);
  const id = normalizedId(options.id === undefined ? 'project-' + randomUUID() : options.id);
  const config = { schemaVersion: 1, kind: 'source-only', projectId: id };
  const bytes = Buffer.from(JSON.stringify(config, null, 2) + '\n', 'utf8');
  const expectedSha256 = createHash('sha256').update(bytes).digest('hex');
  const root = observe(context, () => fs.realpathSync.native(path.resolve(projectPath)));
  requireValue(observe(context, () => fs.statSync(root)).isDirectory(), 'PROJECT_NOT_DIRECTORY', 'The project path is not a directory.');
  const privateRoot = path.join(root, '.nomera-shift');
  const profileFile = path.join(privateRoot, 'profile.json');
  const existingMessage = 'A .nomera-shift entry already exists; source-only initialization will not reuse it.';
  try {
    observe(context, () => fs.lstatSync(privateRoot));
    fail('PROJECT_ALREADY_INITIALIZED', existingMessage);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  try { observe(context, () => fs.mkdirSync(privateRoot, { mode: 0o700 })); }
  catch (error) {
    if (error.code === 'EEXIST') fail('PROJECT_ALREADY_INITIALIZED', existingMessage);
    throw error;
  }
  const identities = noSymlinkPath(root, profileFile, { finalMayBeMissing: true, operationContext: context });
  let publication;
  try { publication = writeJsonFile(profileFile, config, { root, immutable: true, maxBytes: PROFILE_BYTES, operationContext: context }); }
  catch (error) {
    if (error.code === 'EEXIST') fail('PROJECT_ALREADY_INITIALIZED', existingMessage, error.details);
    throw error;
  }
  return afterPublication(publication, config, () => {
    const written = observe(context, () => fs.lstatSync(profileFile, { bigint: true }));
    const loaded = loadSelectedProject(root, {
      purpose: 'source', expectedKind: 'source-only',
      resolveArtifactRoots: false,
    }, true, services, context);
    const changedMessage = 'The new source-only profile changed during initialization; preserve its .nomera-shift entry for reconciliation.';
    requireValue(loaded.projectId === id && loaded.root === root && loaded.privateRoot === privateRoot &&
      loaded.profileFile === profileFile && !Object.hasOwn(loaded, 'sourceRead'),
    'SOURCE_ONLY_INIT_CHANGED', changedMessage);
    const observed = readJsonSnapshot(profileFile, { root, maxBytes: bytes.length, operationContext: context });
    checkPathIdentities(identities, { operationContext: context });
    requireValue(observed.bytes === bytes.length && observed.sha256 === expectedSha256 &&
      observed.identity.dev === String(written.dev) && observed.identity.ino === String(written.ino),
    'SOURCE_ONLY_INIT_CHANGED', changedMessage);
    requireExecutionBudget(context);
    return loaded;
  });
}

export function discoverProject(cwd, explicitProject, options = {}, runtime, services = {}) {
  const context = contextFor(options, runtime);
  if (explicitProject) return loadSelectedProject(path.resolve(cwd, explicitProject), options, true, services, context);
  const matches = [];
  let current = observe(context, () => fs.realpathSync.native(cwd));
  for (;;) {
    const candidate = path.join(current, PROFILE_RELATIVE);
    if (observe(context, () => fs.existsSync(candidate))) matches.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  requireValue(matches.length > 0, 'PROJECT_NOT_FOUND', 'No project here. Use --project PATH at the host root or ask the owner for link ALIAS PROJECT brief.');
  requireValue(matches.length === 1, 'AMBIGUOUS_PROJECT', 'More than one ancestor project profile exists. Select --project PATH explicitly.',
    { candidates: matches, totalCandidates: matches.length, omittedCandidates: 0 });
  return loadSelectedProject(matches[0], options, false, services, context);
}

export function loadProject(projectPath, options = {}, runtime, services = {}) {
  return loadSelectedProject(projectPath, options, true, services, contextFor(options, runtime));
}

function loadSelectedProject(projectPath, options, explicitSelection, services, context) {
  requireExecutionBudget(context);
  const { purpose = 'task', expectedKind, validateCapabilityProfiles = true } = options;
  const capability = options.capability ?? purpose;
  requireValue(['task', 'source', 'doctor'].includes(purpose), 'PROFILE_PURPOSE_INVALID', 'The profile loading purpose is unsupported.');
  requireValue(typeof capability === 'string' && capability.length > 0 && capability.length <= 64,
    'PROFILE_CAPABILITY_INVALID', 'Select one named profile capability.');
  requireValue(expectedKind === undefined || ['task', 'source-only'].includes(expectedKind),
    'PROFILE_KIND_INVALID', 'The expected profile kind is unsupported.');
  const resolveArtifactRoots = options.resolveArtifactRoots ?? (purpose === 'task');
  const locate = () => observe(context, () => fs.realpathSync.native(path.resolve(projectPath)));
  const root = capability === 'game' ? gameFile('GAME_PROJECT_MISSING', locate) : locate();
  const privateRoot = path.join(root, '.nomera-shift');
  const profileFile = path.join(privateRoot, 'profile.json');
  const readProfile = () => readJsonFile(profileFile, { root, maxBytes: PROFILE_BYTES, operationContext: context });
  const profile = capability === 'game' ? gameFile('GAME_PROFILE_MISSING', readProfile) : readProfile();
  requireValue(profile?.schemaVersion === 1, 'PROFILE_VERSION_UNSUPPORTED', 'The profile schemaVersion must be 1.');
  normalizedId(profile.projectId);
  const kind = profile.kind === undefined ? 'task' : profile.kind;
  requireValue(expectedKind === undefined || kind === expectedKind, 'PROFILE_KIND_CHANGED', 'The selected profile kind changed.');
  requireValue(profile.kind === undefined || profile.kind === 'source-only',
    'PROFILE_KIND_UNSUPPORTED', 'The selected profile kind is unsupported.');
  const finish = loaded => {
    // Keep the disk-selected binding before capability composition can replace
    // or mutate its public projection. This is provenance, not enrollment.
    const configured = Object.hasOwn(profile, 'projectOwnerBootstrap');
    const rawSetup = configured ? profile.projectOwnerBootstrap : null;
    // Only three string operands can ever form a binding. Avoid recursively
    // cloning malformed optional JSON, so it cannot break ordinary loading.
    const shaped = rawSetup !== null && typeof rawSetup === 'object' && !Array.isArray(rawSetup) &&
      Object.keys(rawSetup).length === OWNER_SETUP_FIELDS.length &&
      OWNER_SETUP_FIELDS.every(key => Object.hasOwn(rawSetup, key));
    const value = shaped ? Object.freeze(Object.fromEntries(OWNER_SETUP_FIELDS.map(key =>
      [key, typeof rawSetup[key] === 'string' ? rawSetup[key] : null]))) : null;
    const ownerSetupInput = Object.freeze({ kind, projectId: profile.projectId, configured, value });
    const selected = observe(context, () => services.prepareProfile
      ? services.prepareProfile(loaded, { capability, validateCapabilityProfiles, operationContext: context }) : loaded);
    const snapshot = observe(context, () => freezeSnapshot(selected));
    requireValue(!profileContexts.has(snapshot), 'PROFILE_SNAPSHOT_REUSED',
      'Profile composition must return a distinct snapshot for each selected load.');
    profileContexts.set(snapshot, { operationContext: context, ownerSetupInput });
    return snapshot;
  };
  if (kind === 'source-only') {
    requireValue(explicitSelection, 'SOURCE_ONLY_PROJECT_REQUIRED', 'Select a source-only profile explicitly with --project PATH.');
    requireValue((purpose === 'source' || purpose === 'doctor') && (capability === 'source' || capability === 'doctor'),
      'SOURCE_ONLY_OPERATION_REFUSED', 'The selected source-only profile supports source operations and diagnostics only.');
    requireValue(Object.keys(profile).every(key => ['schemaVersion', 'kind', 'projectId', 'sourceRead'].includes(key)),
      'SOURCE_ONLY_PROFILE_INVALID', 'The source-only profile contains an unsupported field.');
    return finish({ schemaVersion: 1, kind: 'source-only', projectId: profile.projectId,
      ...(profile.sourceRead === undefined ? {} : { sourceRead: profile.sourceRead }), root, privateRoot, profileFile });
  }
  requireValue(profile.storage?.adapter === 'sqlite', 'STORAGE_ADAPTER_UNSUPPORTED',
    'Configure a SQLite database file; SQLite is the only supported storage adapter.');
  const storagePath = profile.storage.file;
  requireValue(typeof storagePath === 'string' && storagePath.length > 0 && !path.isAbsolute(storagePath),
    'STORAGE_PATH_INVALID', 'The storage path must be relative to .nomera-shift.');
  const dbPath = path.resolve(privateRoot, storagePath);
  requireValue(isWithin(privateRoot, dbPath) && dbPath !== privateRoot, 'STORAGE_PATH_INVALID', 'The storage path must stay inside .nomera-shift.');
  // Source, doctor, OUTBOX, game, usage profile loading, command checks, census loading, immutable detail reads and native deployment observations do not consume task storage.
  // Provider delivery and other capabilities retain admission for optional task reads.
  if (capability !== 'source' && capability !== 'doctor' &&
      capability !== 'outbox' && capability !== 'game' && capability !== 'artifacts' && capability !== 'command' && capability !== 'census' && capability !== 'usage' && capability !== 'deployment') {
    noSymlinkPath(privateRoot, dbPath, { finalMayBeMissing: true, operationContext: context });
  }
  // Task and role capabilities require coordination storage at admission.
  // Optional task reads still validate storage at their own Store boundary.
  if (capability === 'task' || capability === 'roles') {
    validateWriteAdmission(profile.storage.writeAdmission);
    try { requireValue(observe(context, () => fs.statSync(dbPath)).isFile(), 'STORAGE_PATH_INVALID', 'The SQLite storage file must be a regular file.'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }

  requireValue(Array.isArray(profile.artifactRoots) && profile.artifactRoots.length > 0 && profile.artifactRoots.length <= 32,
    'ARTIFACT_ROOTS_INVALID', 'Configure between one and 32 artifact roots.');
  const artifactRoots = profile.artifactRoots.map(value => {
    requireValue(typeof value === 'string' && value.length > 0, 'ARTIFACT_ROOTS_INVALID', 'Artifact roots must be paths.');
    if (!resolveArtifactRoots) return null;
    const declared = path.resolve(root, value), real = observe(context, () => fs.realpathSync.native(declared));
    requireValue(observe(context, () => fs.statSync(real)).isDirectory(), 'ARTIFACT_ROOTS_INVALID', 'Each artifact root must exist and be a directory.');
    return { declared, real };
  });
  return finish({ ...profile, root, privateRoot, profileFile, dbPath,
    ...(resolveArtifactRoots ? { resolvedArtifactRoots: artifactRoots } : {}) });
}

// Storage selection and the original operation budget; this never opens a store.
export function taskStoreOptions(profile) {
  const selected = profileContexts.get(profile);
  const operationContext = selected?.operationContext;
  // Usage paths can request this projection without ever opening a Store.
  const writeAdmission = profile.storage?.writeAdmission;
  let projectOwnerBootstrap;
  if (selected?.ownerSetupInput.kind === 'task' && selected.ownerSetupInput.configured) {
    try { projectOwnerBootstrap = trustedProjectOwnerSetup(profile); }
    catch (error) {
      // An unusable optional setup grants nothing. Keep ordinary work and
      // permanent replay available; the fresh bootstrap planner refuses the
      // absent anchor. The explicit accessor retains configuration diagnostics.
      if (error?.code !== 'PROJECT_OWNER_SETUP_INVALID') throw error;
    }
  }
  return { kind: profile.kind, adapter: profile.storage?.adapter, dbPath: profile.dbPath, projectId: profile.projectId,
    ...(writeAdmission === undefined ? {} : { writeAdmission }),
    ...(operationContext === undefined ? {} : { operationContext }),
    ...(projectOwnerBootstrap ? { projectOwnerBootstrap } : {}) };
}

// Installation-controlled configuration is the trust anchor. A request, a
// session UUID, author allowlist or a forged profile cannot supply it. Reading
// this tuple never verifies a proof, enrolls an owner or opens task storage.
export function trustedProjectOwnerSetup(profile) {
  requireValue(arguments.length === 1, 'PROJECT_OWNER_SETUP_INPUT_INVALID',
    'Owner setup accepts only one selected profile; request operands are not configuration.');
  const input = profileContexts.get(profile)?.ownerSetupInput;
  requireValue(input?.kind === 'task', 'PROJECT_OWNER_SETUP_PROFILE_REQUIRED',
    'Owner setup requires a genuinely loaded task profile.');
  if (!input.configured) return null;
  const value = input.value;
  const fields = OWNER_SETUP_FIELDS;
  const invalid = 'PROJECT_OWNER_SETUP_INVALID';
  requireValue(value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key)),
  invalid, 'projectOwnerBootstrap must contain exactly ownerId, publicKey and registrarActorId.');
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  requireValue([value.ownerId, value.registrarActorId].every(id =>
    typeof id === 'string' && id.length === 36 && uuid.test(id)),
  invalid, 'Owner and registrar must be explicit canonical lowercase UUIDs.');
  requireValue(typeof value.publicKey === 'string' && value.publicKey.length === 59 &&
    /^[A-Za-z0-9_-]+$/.test(value.publicKey),
  invalid, 'Owner setup needs a canonical Ed25519 public key.');
  const der = Buffer.from(value.publicKey, 'base64url');
  requireValue(der.length === 44 && der.toString('base64url') === value.publicKey,
    invalid, 'Owner setup needs canonical unpadded base64url of Ed25519 SPKI DER.');
  try {
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
    requireValue(key.type === 'public' && key.asymmetricKeyType === 'ed25519' &&
      key.export({ format: 'der', type: 'spki' }).equals(der),
    invalid, 'Owner setup needs canonical Ed25519 SPKI DER.');
  } catch {
    fail(invalid, 'Owner setup needs canonical Ed25519 SPKI DER.');
  }
  return Object.freeze({ projectId: input.projectId, ownerId: value.ownerId,
    publicKey: value.publicKey, registrarActorId: value.registrarActorId });
}
