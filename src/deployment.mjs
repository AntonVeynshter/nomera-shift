import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fail, requireValue } from './errors.mjs';
import { createExecutionContext, requireExecutionBudget } from './execution-context.mjs';
import { hashConfinedArtifact } from './artifacts.mjs';
import { checkPathIdentities, noSymlinkPath } from './paths.mjs';

// The Toolbox inventory checks pin selected rows, hash actual files and recheck
// identities after the whole observation. Project paths and engine rules stay
// in the profile; the existing Shift artifact reader performs the file hashing.
const SHA = /^[a-f0-9]{64}$/i;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const MAX_FILES = 100000;
const own = (value, key) => value && typeof value === 'object' && Object.hasOwn(value, key);
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const identity = stat => Object.fromEntries(
  ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].map(key => [key, String(stat[key])]));
const sameIdentity = (left, right) => JSON.stringify(left) === JSON.stringify(right);

function observe(runtime, invoke) {
  requireExecutionBudget(runtime.operationContext);
  const result = invoke();
  requireExecutionBudget(runtime.operationContext);
  return result;
}

function configuredPath(profile, value) {
  requireValue(typeof value === 'string' && value.length > 0 && !/[\x00-\x1f\x7f]/.test(value),
    'DEPLOYMENT_PROFILE_INVALID', 'Deployment paths must be explicit local paths.');
  return path.resolve(profile.root, value);
}

function directory(profile, value, runtime) {
  const declared = configuredPath(profile, value);
  const identities = noSymlinkPath(path.parse(declared).root, declared, {}, runtime);
  requireValue(observe(runtime, () => fs.statSync(declared)).isDirectory(), 'DEPLOYMENT_ROOT_INVALID', 'The configured deployment root is not a directory.');
  return { declared, real: observe(runtime, () => fs.realpathSync.native(declared)), identities };
}

function stableManifest(file, runtime) {
  const identities = noSymlinkPath(path.parse(file).root, file, {}, runtime);
  const named = observe(runtime, () => fs.lstatSync(file, { bigint: true }));
  requireValue(named.isFile() && named.size <= BigInt(MAX_MANIFEST_BYTES),
    'DEPLOYMENT_MANIFEST_INVALID', 'A manifest must be a regular file of at most 16 MiB.');
  requireExecutionBudget(runtime.operationContext);
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  let failure, failed = false;
  try {
    const before = observe(runtime, () => fs.fstatSync(descriptor, { bigint: true }));
    requireValue(sameIdentity(identity(before), identity(named)), 'DEPLOYMENT_CHANGED', 'The manifest changed before reading.');
    // Read at most the observed size plus one byte, even if a writer grows the
    // file after lstat. A post-read size check alone would not bound allocation.
    const buffer = Buffer.allocUnsafe(Number(before.size) + 1);
    let used = 0;
    while (used < buffer.length) {
      const count = observe(runtime, () => fs.readSync(descriptor, buffer, used, buffer.length - used, null));
      if (!count) break;
      used += count;
    }
    const bytes = buffer.subarray(0, used);
    requireValue(BigInt(bytes.length) === before.size &&
      sameIdentity(identity(before), identity(observe(runtime, () => fs.fstatSync(descriptor, { bigint: true })))) &&
      sameIdentity(identity(before), identity(observe(runtime, () => fs.lstatSync(file, { bigint: true })))),
    'DEPLOYMENT_CHANGED', 'The manifest changed while reading.');
    checkPathIdentities(identities, runtime);
    const snapshot = { bytes, sha256: createHash('sha256').update(bytes).digest('hex'), identity: identity(before) };
    requireExecutionBudget(runtime.operationContext);
    return snapshot;
  } catch (error) { failed = true; failure = error; throw error; }
  finally {
    // Closing the already opened file remains required after budget expiry.
    try { fs.closeSync(descriptor); }
    catch (error) {
      if (!failed) throw error;
      try {
        if (failure instanceof Error) failure.cleanupErrors = [...(failure.cleanupErrors ?? []),
          { phase: 'close-manifest', file, code: error?.code ?? 'IO_ERROR', message: error?.message ?? String(error) }];
      } catch { /* Preserve the original failure if cleanup cannot be annotated. */ }
    }
  }
}

function pointer(value, reference) {
  requireValue(typeof reference === 'string' && reference.length <= 512 &&
    (reference === '' || reference.startsWith('/')) && !/~(?:[^01]|$)/.test(reference),
  'DEPLOYMENT_PROFILE_INVALID', 'Manifest selectors must be JSON pointers.');
  for (const encoded of reference === '' ? [] : reference.slice(1).split('/')) {
    const key = encoded.replaceAll('~1', '/').replaceAll('~0', '~');
    if (!own(value, key)) return undefined;
    value = value[key];
  }
  return value;
}

function relativeFile(value) {
  requireValue(typeof value === 'string' && value.length > 0 && value.length <= 4096 &&
    !/[\\:\x00-\x1f\x7f<>"|?*]/.test(value) &&
    value.split('/').every(part => part && part !== '.' && part !== '..' &&
      !/[ .]$/.test(part) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)),
  'DEPLOYMENT_MEMBER_INVALID', 'Manifest paths must be portable relative file paths without traversal or aliases.');
  return value;
}

function selected(profile, id, runtime) {
  requireExecutionBudget(runtime.operationContext);
  requireValue(typeof id === 'string' && ID.test(id), 'DEPLOYMENT_ID_INVALID', 'Select a configured deployment ID.');
  requireValue(object(profile.deployments) && own(profile.deployments, id),
    'DEPLOYMENT_NOT_CONFIGURED', 'This deployment is not configured in the selected project.');
  const config = profile.deployments[id];
  requireValue(object(config) && object(config.manifest) && typeof config.manifest.sha256 === 'string' && SHA.test(config.manifest.sha256),
    'DEPLOYMENT_PROFILE_INVALID', 'The deployment needs a root and a manifest with its agreed SHA-256.');
  const manifestPath = configuredPath(profile, config.manifest.path);
  const snapshot = stableManifest(manifestPath, runtime);
  requireValue(snapshot.sha256 === config.manifest.sha256.toLowerCase(), 'DEPLOYMENT_MANIFEST_MISMATCH',
    'The manifest does not match the project-pinned SHA-256.');
  let document;
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(snapshot.bytes);
    document = JSON.parse(decoded.replace(/^\uFEFF/, ''));
  } catch { fail('DEPLOYMENT_MANIFEST_INVALID', 'The pinned manifest is not valid JSON.'); }
  requireExecutionBudget(runtime.operationContext);
  const spec = config.manifest;
  const rawRows = pointer(document, spec.rowsPointer ?? '/files');
  requireValue(Array.isArray(rawRows) && rawRows.length > 0 && rawRows.length <= MAX_FILES,
    'DEPLOYMENT_MANIFEST_INVALID', 'The selected inventory must contain between one and 100000 files.');
  const fields = { path: spec.pathKey ?? 'path', bytes: spec.bytesKey ?? 'bytes', sha256: spec.sha256Key ?? 'sha256' };
  for (const key of Object.values(fields)) requireValue(typeof key === 'string' && key.length > 0 && key.length <= 128,
    'DEPLOYMENT_PROFILE_INVALID', 'Inventory field names must be nonempty strings.');
  const prefix = spec.stripPrefix ?? '';
  requireValue(typeof prefix === 'string' && (!prefix || prefix.endsWith('/')),
    'DEPLOYMENT_PROFILE_INVALID', 'A nonempty stripped prefix must end in a slash.');
  if (prefix) relativeFile(prefix.slice(0, -1));
  const names = new Set();
  const rows = rawRows.map(row => {
    requireExecutionBudget(runtime.operationContext);
    requireValue(object(row) && Object.values(fields).every(key => own(row, key)),
      'DEPLOYMENT_MANIFEST_INVALID', 'Every inventory row must name its path, byte count and SHA-256.');
    const original = row[fields.path];
    requireValue(typeof original === 'string' && original.startsWith(prefix), 'DEPLOYMENT_MEMBER_INVALID',
      'An inventory path does not match its configured prefix.');
    const file = relativeFile(original.slice(prefix.length));
    const key = file.normalize('NFC').toLowerCase();
    requireValue(!names.has(key), 'DEPLOYMENT_MEMBER_DUPLICATE', 'The inventory has duplicate or case-colliding paths.');
    names.add(key);
    requireValue(typeof row[fields.sha256] === 'string' && SHA.test(row[fields.sha256]) && Number.isSafeInteger(row[fields.bytes]) && row[fields.bytes] >= 0,
      'DEPLOYMENT_MANIFEST_INVALID', 'Every inventory row needs a valid SHA-256 and nonnegative safe byte count.');
    return { path: file, bytes: row[fields.bytes], sha256: row[fields.sha256].toLowerCase() };
  });
  const totalBytes = rows.reduce((total, row) => total + row.bytes, 0);
  requireValue(Number.isSafeInteger(totalBytes), 'DEPLOYMENT_MANIFEST_INVALID', 'The inventory byte total is too large.');
  const versionSelectors = spec.versions ?? {};
  requireValue(object(versionSelectors) && Object.keys(versionSelectors).length <= 16,
    'DEPLOYMENT_PROFILE_INVALID', 'Configure at most 16 version selectors.');
  const versions = {};
  for (const [name, reference] of Object.entries(versionSelectors)) {
    requireValue(ID.test(name), 'DEPLOYMENT_PROFILE_INVALID', 'Version names must be short identifiers.');
    const value = pointer(document, reference);
    requireValue(value == null || (typeof value === 'string' && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value)) ||
      (typeof value === 'number' && Number.isFinite(value)), 'DEPLOYMENT_MANIFEST_INVALID', 'A declared version must be a short scalar.');
    Object.defineProperty(versions, name, { value: value ?? null, enumerable: true });
  }
  return { id, config, manifestPath, snapshot, rows, versions, totalBytes };
}

function confirmManifest(selection, runtime) {
  const after = stableManifest(selection.manifestPath, runtime);
  requireValue(after.sha256 === selection.snapshot.sha256 &&
    sameIdentity(after.identity, selection.snapshot.identity),
  'DEPLOYMENT_CHANGED', 'The manifest changed during the deployment observation.');
}

function observeTree(profile, rootValue, rows, runtime) {
  const root = directory(profile, rootValue, runtime);
  const confined = { root: root.declared, resolvedArtifactRoots: [root] };
  const observations = [];
  const summary = { matched: 0, missing: 0, mismatched: 0, firstMismatch: null };
  for (const expected of rows) {
    requireExecutionBudget(runtime.operationContext);
    let actual;
    try { actual = hashConfinedArtifact(confined, expected.path, runtime); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      summary.missing += 1;
      summary.firstMismatch ??= { path: expected.path, reason: 'missing' };
      observations.push({ expected, absent: true });
      continue;
    }
    const matches = actual.sha256 === expected.sha256 && actual.bytes === expected.bytes;
    summary[matches ? 'matched' : 'mismatched'] += 1;
    if (!matches) summary.firstMismatch ??= {
      path: expected.path, reason: 'content-mismatch',
      expected: { sha256: expected.sha256, bytes: expected.bytes },
      actual: { sha256: actual.sha256, bytes: actual.bytes },
    };
    observations.push({ expected, actual });
  }
  return { root, observations, summary: { ...summary, matchesManifest: summary.missing === 0 && summary.mismatched === 0 } };
}

function confirmTree(tree, runtime) {
  checkPathIdentities(tree.root.identities, runtime);
  for (const observed of tree.observations) {
    requireExecutionBudget(runtime.operationContext);
    const file = path.join(tree.root.declared, ...observed.expected.path.split('/'));
    if (observed.absent) {
      try { noSymlinkPath(tree.root.declared, file, {}, runtime); observe(runtime, () => fs.lstatSync(file)); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      fail('DEPLOYMENT_CHANGED', 'A missing inventory member appeared during the observation.');
    }
    noSymlinkPath(tree.root.declared, file, {}, runtime);
    const stat = observe(runtime, () => fs.lstatSync(file, { bigint: true }));
    requireValue(stat.isFile() && sameIdentity(identity(stat), observed.actual.identity) &&
      observe(runtime, () => fs.realpathSync.native(file)) === observed.actual.realPath,
    'DEPLOYMENT_CHANGED', 'An inventory member changed after its checksum was calculated.');
  }
}

function brief(profile, selection, kind) {
  return {
    ok: true, kind, projectId: profile.projectId, deploymentId: selection.id,
    manifestSha256: selection.snapshot.sha256, files: selection.rows.length, bytes: selection.totalBytes,
    declaredVersions: selection.versions, coverage: 'manifest-files-only',
    extraFilesChecked: false, runtimeObserved: false,
  };
}

// The task can be created before the target exists. Bind the agreed lexical
// destination and inventory selection, not an inode that installation replaces.
export function getDeploymentBinding(profile, id, options = {}) {
  const runtime = { operationContext: createExecutionContext(options) };
  const selection = selected(profile, id, runtime);
  const spec = selection.config.manifest;
  const binding = {
    schemaVersion: 1, mode: 'installed-manifest',
    projectId: profile.projectId, deploymentId: id,
    targetRoot: configuredPath(profile, selection.config.root),
    manifestPath: selection.manifestPath,
    manifestSha256: selection.snapshot.sha256,
    rowsPointer: spec.rowsPointer ?? '/files',
    pathKey: spec.pathKey ?? 'path', bytesKey: spec.bytesKey ?? 'bytes',
    sha256Key: spec.sha256Key ?? 'sha256', stripPrefix: spec.stripPrefix ?? '',
  };
  requireValue(Buffer.byteLength(JSON.stringify(binding)) <= 16384, 'DEPLOYMENT_PROFILE_INVALID',
    'The normalized deployment binding must fit within 16 KiB.');
  confirmManifest(selection, runtime);
  requireExecutionBudget(runtime.operationContext);
  return binding;
}

export function listDeployments(profile) {
  requireValue(profile.deployments === undefined || object(profile.deployments),
    'DEPLOYMENT_PROFILE_INVALID', 'Deployments must be an object keyed by stable IDs.');
  const items = Object.keys(profile.deployments ?? {}).sort();
  requireValue(items.length <= 128 && items.every(id => ID.test(id)), 'DEPLOYMENT_PROFILE_INVALID',
    'Configure at most 128 deployments with short identifiers.');
  return { ok: true, kind: 'deployment-list', projectId: profile.projectId, items, count: items.length,
    configurationOnly: true, runtimeObserved: false };
}

export function showDeployment(profile, id, options = {}) {
  const runtime = { operationContext: createExecutionContext(options) };
  const selection = selected(profile, id, runtime);
  confirmManifest(selection, runtime);
  requireExecutionBudget(runtime.operationContext);
  return { ...brief(profile, selection, 'deployment-manifest'), filesVerified: false };
}

export function verifyDeployment(profile, id, { compareSource = false, ...options } = {}) {
  const runtime = { operationContext: createExecutionContext(options) };
  requireExecutionBudget(runtime.operationContext);
  const startedAt = new Date().toISOString();
  const selection = selected(profile, id, runtime);
  requireValue(!compareSource || typeof selection.config.sourceRoot === 'string',
    'DEPLOYMENT_SOURCE_NOT_CONFIGURED', 'This deployment has no configured source root to compare.');
  const installed = observeTree(profile, selection.config.root, selection.rows, runtime);
  const source = compareSource ? observeTree(profile, selection.config.sourceRoot, selection.rows, runtime) : null;
  confirmTree(installed, runtime);
  if (source) confirmTree(source, runtime);
  confirmManifest(selection, runtime);
  requireExecutionBudget(runtime.operationContext);
  const matches = installed.summary.matchesManifest && (!source || source.summary.matchesManifest);
  return { ...brief(profile, selection, compareSource ? 'deployment-comparison' : 'deployment-verification'),
    ok: matches, status: matches ? 'manifest-match' : 'manifest-mismatch',
    installed: installed.summary, ...(source ? { source: source.summary } : {}),
    filesVerified: true, startedAt, observedAt: new Date().toISOString(),
    stableObservation: true, atomicSnapshot: false };
}
