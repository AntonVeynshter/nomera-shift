import fs from 'node:fs';
import path from 'node:path';
import { requireValue } from './errors.mjs';
import { createExecutionContext, requireExecutionBudget, isExecutionControlError } from './execution-context.mjs';
import { checkPathIdentities, isWithin, noSymlinkPath } from './paths.mjs';
import { MAX_OUTPUT_BYTES } from './format.mjs';
import { VERSION } from './version.mjs';
import { diagnosticServices } from './profile-composition.mjs';

const MAX_ISSUES = 4;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
const pathKey = value => process.platform === 'win32' ? value.toLowerCase() : value;
const samePath = (a, b) => pathKey(a) === pathKey(b);
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const UNAVAILABLE = code => ({ state: 'unavailable', code });

function observe(operationContext, inspect) {
  requireExecutionBudget(operationContext);
  const value = inspect();
  // A synchronous OS call cannot be interrupted. Observe expiry after it returns.
  requireExecutionBudget(operationContext);
  return value;
}

function directoryIdentity(stat) {
  return { dev: String(stat.dev), ino: String(stat.ino), birthtimeNs: String(stat.birthtimeNs) };
}
function fileIdentity(stat) {
  return { ...directoryIdentity(stat), size: String(stat.size), mtimeNs: String(stat.mtimeNs),
    ctimeNs: String(stat.ctimeNs), nlink: String(stat.nlink) };
}
function directoryFailure(error) {
  if (isExecutionControlError(error)) throw error;
  if (error?.code === 'ENOENT') return { state: 'missing', code: 'DIRECTORY_MISSING' };
  if (error?.code === 'ENOTDIR' || error?.code === 'PATH_NOT_DIRECTORY')
    return { state: 'refused', code: 'DIRECTORY_NOT_DIRECTORY' };
  if (error?.code === 'SYMLINK_PATH_REFUSED' || error?.code === 'ELOOP')
    return { state: 'refused', code: 'DIRECTORY_SYMLINK_REFUSED' };
  if (error?.code === 'EACCES' || error?.code === 'EPERM')
    return { state: 'refused', code: 'DIRECTORY_ACCESS_DENIED' };
  if (error?.code === 'PATH_CHANGED_DURING_READ')
    return { state: 'refused', code: 'DIRECTORY_CHANGED' };
  return { state: 'refused', code: 'DIRECTORY_UNAVAILABLE' };
}

// Metadata only. Checking the directory does not prove that file reads/writes,
// task operations, a native process or an MCP connection would succeed.
function inspectDirectory(directory, { sourceDeniedPaths = [] } = {}, operationContext) {
  try {
    const identities = noSymlinkPath(path.parse(directory).root, directory, {}, { operationContext });
    const before = observe(operationContext, () => fs.lstatSync(directory, { bigint: true }));
    if (!before.isDirectory()) return { state: 'refused', code: 'DIRECTORY_NOT_DIRECTORY' };
    const real = observe(operationContext, () => fs.realpathSync.native(directory));
    checkPathIdentities(identities, { operationContext });
    const after = observe(operationContext, () => fs.lstatSync(directory, { bigint: true }));
    if (!after.isDirectory() || after.isSymbolicLink() ||
        !equal(directoryIdentity(before), directoryIdentity(after)) ||
        !samePath(observe(operationContext, () => fs.realpathSync.native(directory)), real))
      return { state: 'refused', code: 'DIRECTORY_CHANGED' };
    if (sourceDeniedPaths.some(denied => isWithin(denied, real)))
      return { state: 'refused', code: 'SOURCE_ROOT_EXCLUDED' };
    return { state: 'present' };
  } catch (error) { return directoryFailure(error); }
}

function inspectSqlite(profile, operationContext) {
  const name = profile.storage.file;
  const privateRoot = path.resolve(profile.root, '.nomera-shift');
  if (typeof name !== 'string' || !name.trim() || name.includes('\0') || path.isAbsolute(name)) {
    return UNAVAILABLE('SQLITE_PATH_INVALID');
  }
  const file = path.resolve(privateRoot, name);
  if (file === privateRoot || !isWithin(privateRoot, file)) return UNAVAILABLE('SQLITE_PATH_INVALID');
  try {
    noSymlinkPath(privateRoot, file, { finalMayBeMissing: true }, { operationContext });
    const stat = observe(operationContext, () => fs.lstatSync(file));
    if (!stat.isFile()) return UNAVAILABLE('SQLITE_NOT_FILE');
    return { state: 'unverified', code: 'SQLITE_NOT_OPENED' };
  } catch (error) {
    if (isExecutionControlError(error)) throw error;
    if (error?.code === 'ENOENT') return { state: 'configured', code: 'SQLITE_NOT_CREATED' };
    if (error?.code === 'ENOTDIR' || error?.code === 'PATH_NOT_DIRECTORY') return UNAVAILABLE('SQLITE_NOT_FILE');
    if (error?.code === 'SYMLINK_PATH_REFUSED' || error?.code === 'ELOOP') return UNAVAILABLE('SQLITE_SYMLINK_REFUSED');
    return UNAVAILABLE('SQLITE_UNAVAILABLE');
  }
}

function inspectTask(profile, operationContext) {
  const database = inspectSqlite(profile, operationContext);
  return { adapter: 'sqlite', engine: 'node:sqlite', state: database.state, database,
    storeOpened: false, operationTested: false };
}

function unavailableCapability(code) {
  return { configured: true, state: 'unavailable', code, operationTested: false };
}
function sourceRootStatus(projectRoot, reference, deniedPaths, operationContext) {
  const root = path.resolve(projectRoot, reference);
  if (root.split(/[\\/]/u).some(part => ['.nomera-shift', '.git'].includes(part.toLowerCase())))
    return { state: 'refused', code: 'SOURCE_ROOT_PRIVATE' };
  if (deniedPaths.some(denied => isWithin(denied, root)))
    return { state: 'refused', code: 'SOURCE_ROOT_EXCLUDED' };
  // Credential filename rules concern files, not a source directory named
  // "credentials". A project's credential directories use explicit deniedPaths.
  return inspectDirectory(root, { sourceDeniedPaths: deniedPaths }, operationContext);
}
function sourceFileFailure(error, observed) {
  if (isExecutionControlError(error)) throw error;
  if (error?.code === 'SYMLINK_PATH_REFUSED' || error?.code === 'ELOOP')
    return { state: 'refused', code: observed ? 'SOURCE_FILE_CHANGED' : 'SOURCE_FILE_SYMLINK_REFUSED' };
  if (error?.code === 'PATH_CHANGED_DURING_READ')
    return { state: 'refused', code: 'SOURCE_FILE_CHANGED' };
  if (error?.code === 'ENOENT')
    return observed ? { state: 'refused', code: 'SOURCE_FILE_CHANGED' } : { state: 'missing', code: 'SOURCE_FILE_MISSING' };
  if (error?.code === 'ENOTDIR' || error?.code === 'PATH_NOT_DIRECTORY')
    return { state: 'refused', code: observed ? 'SOURCE_FILE_CHANGED' : 'SOURCE_FILE_NOT_FILE' };
  if (error?.code === 'EACCES' || error?.code === 'EPERM')
    return { state: 'refused', code: 'SOURCE_FILE_ACCESS_DENIED' };
  return { state: 'refused', code: 'SOURCE_FILE_UNAVAILABLE' };
}

// Inspect only the declared file's metadata. A present entry is not evidence
// that its text, content screening or a source read would be accepted.
function sourceFileStatus(projectRoot, reference, deniedPaths, maxFileBytes, operationContext) {
  let observed = false;
  try {
    const file = path.resolve(projectRoot, reference);
    if (diagnosticServices.privateSourceReason(file)) return { state: 'refused', code: 'SOURCE_FILE_PRIVATE' };
    if (deniedPaths.some(denied => isWithin(denied, file)))
      return { state: 'refused', code: 'SOURCE_FILE_EXCLUDED' };
    const identities = noSymlinkPath(path.parse(file).root, file, {}, { operationContext });
    observed = true;
    const before = observe(operationContext, () => fs.lstatSync(file, { bigint: true }));
    if (!before.isFile()) return { state: 'refused', code: 'SOURCE_FILE_NOT_FILE' };
    const real = observe(operationContext, () => fs.realpathSync.native(file));
    if (diagnosticServices.privateSourceReason(real)) return { state: 'refused', code: 'SOURCE_FILE_PRIVATE' };
    if (deniedPaths.some(denied => isWithin(denied, real)))
      return { state: 'refused', code: 'SOURCE_FILE_EXCLUDED' };
    if (before.size > BigInt(maxFileBytes))
      return { state: 'refused', code: 'SOURCE_FILE_TOO_LARGE' };
    checkPathIdentities(identities, { operationContext });
    const after = observe(operationContext, () => fs.lstatSync(file, { bigint: true }));
    if (!after.isFile() || after.isSymbolicLink() ||
        !equal(fileIdentity(before), fileIdentity(after)) ||
        !samePath(observe(operationContext, () => fs.realpathSync.native(file)), real))
      return { state: 'refused', code: 'SOURCE_FILE_CHANGED' };
    return { state: 'present' };
  } catch (error) { return sourceFileFailure(error, observed); }
}

function inspectSourceRead(profile, operationContext) {
  requireExecutionBudget(operationContext);
  if (profile.sourceRead === undefined) return { configured: false, state: 'not-configured' };
  let config;
  try { config = observe(operationContext, () => diagnosticServices.validateSourceReadProfile(profile)); }
  catch (error) {
    if (isExecutionControlError(error)) throw error;
    return unavailableCapability('SOURCE_READ_PROFILE_INVALID');
  }
  const deniedPaths = [...new Set(config.deniedPaths.flatMap(reference =>
    observe(operationContext, () => diagnosticServices.resolveSourceDeniedPaths(profile.root, [reference]))))];
  const roots = { configured: config.roots.length, present: 0, missing: 0, refused: 0 };
  const issues = [];
  let omittedCount = 0;
  for (let rootIndex = 0; rootIndex < config.roots.length; rootIndex += 1) {
    let result;
    try { result = sourceRootStatus(profile.root, config.roots[rootIndex], deniedPaths, operationContext); }
    catch (error) { result = directoryFailure(error); }
    roots[result.state] += 1;
    if (result.state !== 'present') {
      if (issues.length < MAX_ISSUES) issues.push({ rootIndex, code: result.code });
      else omittedCount += 1;
    }
  }
  const files = { configured: config.files.length, present: 0, missing: 0, refused: 0 };
  for (let fileIndex = 0; fileIndex < config.files.length; fileIndex += 1) {
    const result = sourceFileStatus(profile.root, config.files[fileIndex], deniedPaths, config.maxFileBytes, operationContext);
    files[result.state] += 1;
    if (result.state !== 'present') {
      if (issues.length < MAX_ISSUES) issues.push({ fileIndex, code: result.code });
      else omittedCount += 1;
    }
  }
  return { configured: true, state: 'configured', roots,
    ...(Object.hasOwn(profile.sourceRead, 'files') ? { files } : {}),
    maxFileBytes: config.maxFileBytes,
    deniedPathCount: config.deniedPaths.length, issues, omittedCount, operationTested: false };
}
function inspectOutbox(profile, operationContext) {
  requireExecutionBudget(operationContext);
  if (profile.outbox === undefined) return { configured: false, state: 'not-configured' };
  let config;
  try { config = observe(operationContext, () => diagnosticServices.validateOutboxProfile(profile)); }
  catch (error) {
    if (isExecutionControlError(error)) throw error;
    return unavailableCapability('OUTBOX_PROFILE_INVALID');
  }
  return { configured: true, state: 'configured', directory: inspectDirectory(config.directory, {}, operationContext), operationTested: false };
}

// The local profile owner is trusted, as for the other Shift commands.
// Return only an explicit safe projection: never raw paths, profile content,
// owner/session IDs, environmental values or filesystem messages.
// "ok" means this diagnostic completed; it is not operational acceptance.
export function inspectProject(profile, { deadlineMs, operationContext } = {}) {
  const context = createExecutionContext({ deadlineMs, operationContext });
  requireExecutionBudget(context);
  const sourceOnly = profile?.kind === 'source-only';
  requireValue(profile && typeof profile === 'object' && typeof profile.root === 'string' &&
    profile.root.length > 0 && !profile.root.includes('\0') && typeof profile.projectId === 'string' && PROJECT_ID.test(profile.projectId) &&
    (profile.kind === undefined || sourceOnly) && (sourceOnly || profile.storage?.adapter === 'sqlite'),
  'DOCTOR_PROFILE_INVALID', 'Doctor requires a valid explicitly selected project profile.');
  if (sourceOnly) {
    // Reject mixed direct API objects without evaluating their task fields.
    // Loaded source-only profiles never carry these properties.
    requireValue(!['storage', 'artifactRoots', 'runner', 'acceptance', 'policy', 'outbox', 'deployments',
      'dbPath', 'helperPath', 'helperSha256', 'resolvedArtifactRoots'].some(key => Object.hasOwn(profile, key)),
    'DOCTOR_PROFILE_INVALID', 'Doctor requires a valid explicitly selected project profile.');
  }
  const result = {
    ok: true, kind: 'project-diagnostics', version: VERSION, projectId: profile.projectId, readOnly: true,
    ...(sourceOnly ? { profileKind: 'source-only' } : {}),
    task: sourceOnly
      ? { state: 'disabled', code: 'SOURCE_ONLY_PROFILE', storeOpened: false, operationTested: false }
      : inspectTask(profile, context),
    sourceRead: inspectSourceRead(profile, context),
    outbox: sourceOnly ? { configured: false, state: 'not-configured' } : inspectOutbox(profile, context),
  };
  requireValue(Buffer.byteLength(JSON.stringify(result) + '\n', 'utf8') <= MAX_OUTPUT_BYTES,
    'DOCTOR_OUTPUT_TOO_LARGE', 'The diagnostic summary exceeds its bounded output budget.');
  requireExecutionBudget(context);
  return result;
}
