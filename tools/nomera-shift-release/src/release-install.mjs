import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fail, requireValue } from './errors.mjs';
import { isWithin, noSymlinkPath, checkPathIdentities, ensurePrivateDirectory } from './paths.mjs';
import { verifyPackage } from './release-package.mjs';

const POINTER_SCHEMA = 'shift.deployment.v1';
const RECEIPT_SCHEMA = 'shift.staged-release.v1';
const HEX64 = /^[a-f0-9]{64}$/;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function overlap(left, right) {
  if (isWithin(left, right) || isWithin(right, left)) return true;
  const leftAncestors = existingPath(left), rightAncestors = existingPath(right);
  const leftLeaf = leftAncestors.at(-1), rightLeaf = rightAncestors.at(-1);
  const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
  // APFS may resolve differently cased spellings to the same existing directory.
  // Compare actual identities; do not make case-sensitive POSIX paths case-blind.
  return (leftLeaf?.path === left && rightAncestors.some(item => same(leftLeaf, item))) ||
    (rightLeaf?.path === right && leftAncestors.some(item => same(rightLeaf, item)));
}

function absolute(value, label) {
  requireValue(typeof value === 'string' && value.length > 0 && path.isAbsolute(value),
    'DEPLOYMENT_PATH_INVALID', `${label} must be an absolute path.`);
  return path.resolve(value);
}

// Validate every existing ancestor, including ancestors above installRoot.
function existingPath(filename) {
  const root = path.parse(filename).root;
  let current = root;
  const identities = [];
  for (const component of ['', ...path.relative(root, filename).split(path.sep).filter(Boolean)]) {
    if (component) current = path.join(current, component);
    let stat;
    try { stat = fs.lstatSync(current, { bigint: true }); }
    catch (error) { if (error.code === 'ENOENT') break; throw error; }
    requireValue(!stat.isSymbolicLink(), 'SYMLINK_PATH_REFUSED', 'Deployment paths cannot contain links or junctions.');
    if (current !== filename) requireValue(stat.isDirectory(), 'PATH_NOT_DIRECTORY', 'A deployment ancestor is not a directory.');
    identities.push({ path: current, dev: String(stat.dev), ino: String(stat.ino) });
  }
  return identities;
}

function layout(installRoot, protectedPaths = [], packageDirectory) {
  const root = absolute(installRoot, 'installRoot');
  requireValue(Array.isArray(protectedPaths), 'DEPLOYMENT_PATH_INVALID', 'protectedPaths must be an array.');
  const managed = ['releases', 'receipts', 'current.json', '.deploy.lock'].map(name => path.join(root, name));
  existingPath(root);
  for (const target of managed) existingPath(target);
  const source = packageDirectory === undefined ? null : absolute(packageDirectory, 'packageDirectory');
  if (source) {
    existingPath(source);
    requireValue(!overlap(source, root), 'DEPLOYMENT_PATH_OVERLAP', 'The package source and installation must not overlap.');
  }
  for (const item of protectedPaths) {
    const protectedPath = absolute(item, 'protectedPaths entry');
    existingPath(protectedPath);
    requireValue(!managed.some(target => overlap(target, protectedPath)) && (!source || !overlap(source, protectedPath)),
      'DEPLOYMENT_PATH_OVERLAP', 'A managed deployment path overlaps protected project data.', { path: protectedPath });
  }
  return { root, source, releases: managed[0], receipts: managed[1], pointer: managed[2], lock: managed[3] };
}

function readBytes(filename, maxBytes = 1024 * 1024) {
  const identities = noSymlinkPath(path.parse(filename).root, filename);
  const descriptor = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const before = fs.fstatSync(descriptor, { bigint: true });
    const leaf = identities.at(-1);
    requireValue(before.isFile() && before.size <= BigInt(maxBytes) && String(before.dev) === leaf.dev && String(before.ino) === leaf.ino,
      'DEPLOYMENT_RECORD_INVALID', 'Deployment metadata must be a bounded regular file.');
    const selectedSize = Number(before.size), buffer = Buffer.allocUnsafe(selectedSize + 1);
    let total = 0;
    for (;;) {
      const count = fs.readSync(descriptor, buffer, total, buffer.length - total, null);
      if (!count) break;
      total += count;
      requireValue(total <= selectedSize, 'DEPLOYMENT_RECORD_CHANGED', 'Deployment metadata grew while reading.');
    }
    const bytes = buffer.subarray(0, total);
    const after = fs.fstatSync(descriptor, { bigint: true });
    requireValue(['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(key => before[key] === after[key]) && BigInt(bytes.length) === after.size,
      'DEPLOYMENT_RECORD_CHANGED', 'Deployment metadata changed while reading.');
    checkPathIdentities(identities);
    return bytes;
  } finally { fs.closeSync(descriptor); }
}

function json(bytes, label) {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { fail('DEPLOYMENT_RECORD_INVALID', `${label} is not valid UTF-8 JSON.`); }
}

function releaseIdentity(value) {
  requireValue(object(value) && HEX64.test(value.releaseId || '') && value.manifestSha256 === value.releaseId &&
    value.relativeDirectory === `releases/${value.releaseId}` && typeof value.version === 'string' &&
    /^[a-f0-9]{40}$/.test(value.revision || '') && /^[a-z0-9]+-[a-z0-9]+$/.test(value.platform || ''),
  'DEPLOYMENT_RECORD_INVALID', 'A release identity is incomplete or does not name its immutable directory.');
  return value;
}

function pointerValue(bytes) {
  const pointer = json(bytes, 'current.json');
  requireValue(object(pointer) && pointer.schema === POINTER_SCHEMA,
    'UNSUPPORTED_DEPLOYMENT_POINTER', 'This pointer needs an explicit migration before deployment; legacy entry/profile records are not rewritten.');
  releaseIdentity(pointer.current);
  requireValue(pointer.previous === null || object(pointer.previous), 'DEPLOYMENT_RECORD_INVALID', 'previous must be a release identity or null.');
  if (pointer.previous) releaseIdentity(pointer.previous);
  requireValue(Number.isSafeInteger(pointer.generation) && pointer.generation > 0,
    'DEPLOYMENT_RECORD_INVALID', 'The deployment generation is invalid.');
  return pointer;
}

function snapshot(paths) {
  let bytes;
  try { bytes = readBytes(paths.pointer); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { status: 'not-installed', installRoot: paths.root, pointerPath: paths.pointer,
      pointer: null, current: null, previous: null, currentSha256: null };
  }
  const pointer = pointerValue(bytes);
  return { status: 'installed', installRoot: paths.root, pointerPath: paths.pointer,
    pointer, current: pointer.current, previous: pointer.previous, currentSha256: sha(bytes) };
}

/** Read only: a pointer is identity evidence, not a package integrity check. */
export function readDeployment({ installRoot } = {}) {
  return snapshot(layout(installRoot));
}

function expectedPointer(value, allowNull) {
  requireValue((allowNull && value === null) || (typeof value === 'string' && HEX64.test(value)),
    'EXPECTED_CURRENT_REQUIRED', 'Supply the observed current.json SHA-256; explicit null is only allowed for a first activation.');
}

function matchPointer(observed, expected) {
  requireValue(observed.currentSha256 === expected, 'DEPLOYMENT_CURRENT_CONFLICT',
    'current.json no longer matches the observed pointer. Read it again before deciding.',
    { expectedCurrentSha256: expected, actualCurrentSha256: observed.currentSha256 });
}

function withLock(paths, action, callback) {
  ensurePrivateDirectory(path.parse(paths.root).root, path.relative(path.parse(paths.root).root, paths.root));
  const rootIdentities = noSymlinkPath(path.parse(paths.root).root, paths.root);
  let descriptor;
  try { descriptor = fs.openSync(paths.lock, 'wx', 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') fail('DEPLOYMENT_LOCKED', 'A deployment lock exists. It is never removed automatically.');
    throw error;
  }
  const lockBytes = Buffer.from(JSON.stringify({ schema: 'shift.deployment-lock.v1', token: randomUUID(), pid: process.pid, action, createdAt: new Date().toISOString() }) + '\n');
  let initialized = false;
  try {
    fs.writeFileSync(descriptor, lockBytes);
    fs.fsyncSync(descriptor);
    initialized = true;
    checkPathIdentities(rootIdentities);
    ensurePrivateDirectory(paths.root, 'releases');
    ensurePrivateDirectory(paths.root, 'receipts');
    return callback();
  } finally {
    fs.closeSync(descriptor);
    // Never delete a replacement lock or an ambiguous partially written lock.
    if (initialized) {
      const current = readBytes(paths.lock);
      requireValue(current.equals(lockBytes), 'DEPLOYMENT_LOCK_CHANGED', 'The deployment lock changed; preserve it and inspect current.json.', { mutationMayHaveCompleted: true });
      fs.unlinkSync(paths.lock);
    }
  }
}

function syncDirectory(directory) {
  if (process.platform === 'win32') return;
  const descriptor = fs.openSync(directory, fs.constants.O_RDONLY);
  try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
}

function writeTemporaryRecord(directory, prefix, value) {
  const temporary = path.join(directory, `.${prefix}-${randomUUID()}.tmp`);
  const descriptor = fs.openSync(temporary, 'wx', 0o600);
  let complete = false;
  try {
    fs.writeFileSync(descriptor, JSON.stringify(value, null, 2) + '\n');
    fs.fsyncSync(descriptor);
    complete = true;
  } finally {
    try { fs.closeSync(descriptor); }
    finally { if (!complete) fs.unlinkSync(temporary); }
  }
  return temporary;
}

function writeNewRecord(filename, value) {
  const temporary = writeTemporaryRecord(path.dirname(filename), 'record', value);
  try {
    requireValue(!fs.existsSync(filename), 'DEPLOYMENT_RECORD_EXISTS', 'An immutable deployment record already exists.');
    fs.renameSync(temporary, filename);
    syncDirectory(path.dirname(filename));
  } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}

function copyPayload(sourceRoot, destinationRoot, relative) {
  const source = path.join(sourceRoot, ...relative.split('/'));
  const target = path.join(destinationRoot, ...relative.split('/'));
  const identities = noSymlinkPath(path.parse(source).root, source);
  ensurePrivateDirectory(destinationRoot, path.relative(destinationRoot, path.dirname(target)));
  const input = fs.openSync(source, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  let output;
  try {
    const before = fs.fstatSync(input, { bigint: true });
    const leaf = identities.at(-1);
    requireValue(before.isFile() && String(before.dev) === leaf.dev && String(before.ino) === leaf.ino,
      'PACKAGE_CHANGED_DURING_READ', 'The source payload changed before copying.');
    output = fs.openSync(target, 'wx', Number(before.mode & 0o777n));
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let count, copiedBytes = 0;
    while ((count = fs.readSync(input, buffer, 0, buffer.length, null)) !== 0) {
      copiedBytes += count;
      requireValue(BigInt(copiedBytes) <= before.size, 'PACKAGE_CHANGED_DURING_READ', 'The source payload grew while copying.');
      let written = 0;
      while (written < count) written += fs.writeSync(output, buffer, written, count - written, null);
    }
    fs.fchmodSync(output, Number(before.mode & 0o777n));
    fs.fsyncSync(output);
    const after = fs.fstatSync(input, { bigint: true });
    requireValue(['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(key => before[key] === after[key]),
      'PACKAGE_CHANGED_DURING_READ', 'The source payload changed while copying.');
    checkPathIdentities(identities);
  } finally { if (output !== undefined) fs.closeSync(output); fs.closeSync(input); }
}

function verifyIdentity(paths, identity) {
  releaseIdentity(identity);
  const directory = path.join(paths.root, ...identity.relativeDirectory.split('/'));
  const verification = verifyPackage({ directory, expectedVersion: identity.version, expectedRevision: identity.revision,
    expectedPlatform: identity.platform, expectedManifestSha256: identity.manifestSha256, requireHostPlatform: true });
  return { directory, verification };
}

function stagedIdentity(paths, releaseId) {
  requireValue(typeof releaseId === 'string' && HEX64.test(releaseId), 'DEPLOYMENT_RELEASE_INVALID', 'releaseId must be a full manifest SHA-256.');
  const record = json(readBytes(path.join(paths.receipts, `${releaseId}.json`)), 'staged release receipt');
  requireValue(record.schema === RECEIPT_SCHEMA && record.releaseId === releaseId,
    'DEPLOYMENT_RECORD_INVALID', 'The staged release receipt does not match the requested release.');
  return releaseIdentity(record);
}


/**
 * Read-only selection for a foreground entry. The current pointer chooses the
 * release, the staged receipt corroborates it, and the complete package is
 * verified before the declared entry can be launched. No deployment lock is held.
 */
export function inspectCurrentRelease({ installRoot, relativeEntry } = {}) {
  requireValue(typeof relativeEntry === 'string' && relativeEntry.length > 0,
    'DEPLOYMENT_ENTRY_UNAVAILABLE', 'Select a declared entry from the current immutable release.');
  const paths = layout(installRoot), observed = snapshot(paths);
  requireValue(observed.current, 'DEPLOYMENT_NOT_INSTALLED', 'An adopted current installation is required.');
  const rootIdentities = noSymlinkPath(path.parse(paths.root).root, paths.root);
  const receiptPath = path.join(paths.receipts, observed.current.releaseId + '.json');
  const receiptIdentities = noSymlinkPath(paths.root, receiptPath);
  const identity = stagedIdentity(paths, observed.current.releaseId);
  const fields = ['releaseId', 'relativeDirectory', 'version', 'revision', 'platform', 'manifestSha256'];
  requireValue(fields.every(key => identity[key] === observed.current[key]),
    'DEPLOYMENT_RECORD_INVALID', 'The current pointer and staged receipt identify different releases.');
  const selected = verifyIdentity(paths, identity);
  const manifestBytes = readBytes(path.join(selected.directory, 'RELEASE.json'), 8 * 1024 * 1024);
  requireValue(sha(manifestBytes) === identity.manifestSha256,
    'PACKAGE_MANIFEST_PIN_MISMATCH', 'The current manifest changed after package verification.');
  const manifest = json(manifestBytes, 'RELEASE.json');
  const declared = manifest.inventory.find(item => item.path === relativeEntry);
  requireValue(declared && Number.isSafeInteger(declared.bytes) && declared.bytes >= 0 && declared.bytes <= 1024 * 1024,
    'DEPLOYMENT_ENTRY_UNAVAILABLE', 'The current package has no supported declared foreground entry.');
  // The selected path is from the already verified manifest; configuration
  // cannot redirect this selector outside the immutable package.
  const entry = path.join(selected.directory, ...relativeEntry.split('/'));
  const entryIdentities = noSymlinkPath(paths.root, entry);
  const recheckEntry = () => {
    const bytes = readBytes(entry);
    requireValue(bytes.length === declared.bytes && sha(bytes) === declared.sha256,
      'PACKAGE_FILE_HASH_MISMATCH', 'The selected foreground entry changed after verification.');
  };
  const recheck = () => {
    checkPathIdentities(rootIdentities);
    checkPathIdentities(receiptIdentities);
    checkPathIdentities(entryIdentities);
    matchPointer(snapshot(paths), observed.currentSha256);
    const currentReceipt = stagedIdentity(paths, identity.releaseId);
    requireValue(fields.every(key => currentReceipt[key] === identity[key]),
      'DEPLOYMENT_RECORD_CHANGED', 'The selected staged receipt changed before launch.');
    recheckEntry();
    checkPathIdentities(rootIdentities);
    checkPathIdentities(receiptIdentities);
    checkPathIdentities(entryIdentities);
  };
  recheck();
  return { status: 'verified-current', currentSha256: observed.currentSha256,
    releaseId: identity.releaseId, version: identity.version, revision: identity.revision, platform: identity.platform,
    directory: selected.directory, entry, verification: selected.verification, recheck };
}

function diskFloor(value = 0) {
  requireValue((typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) ||
    (typeof value === 'string' && /^[0-9]{1,128}$/.test(value)) || (typeof value === 'bigint' && value >= 0n),
  'DEPLOYMENT_DISK_BUDGET_INVALID', 'minFreeBytes must be a nonnegative integer or a decimal integer string.');
  return BigInt(value);
}

function checkDiskBudget(root, floor, extra = 0n) {
  let existing = root;
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    requireValue(parent !== existing, 'DEPLOYMENT_PATH_INVALID', 'The installation volume does not exist.');
    existing = parent;
  }
  existingPath(existing);
  const stat = fs.statfsSync(existing, { bigint: true });
  const free = stat.bavail * stat.bsize;
  requireValue(free >= floor + extra, 'DEPLOYMENT_DISK_BUDGET',
    'Free space is below the deployment reserve and staging budget.',
    { freeBytes: String(free), minimumFreeBytes: String(floor + extra) });
  return free;
}

function stageVerified(paths, pins, verification, floor) {
  const diskBefore = checkDiskBudget(paths.root, floor, BigInt(verification.unpackedBytes) + 1024n * 1024n);
  const releaseId = verification.manifestSha256;
  const identity = { releaseId, relativeDirectory: `releases/${releaseId}`, version: verification.version,
    revision: verification.revision, platform: verification.platform, manifestSha256: releaseId,
    payloadInventorySha256: verification.payloadInventorySha256 };
  const directory = path.join(paths.releases, releaseId);
  const receiptPath = path.join(paths.receipts, `${releaseId}.json`);
  const existed = fs.existsSync(directory);
  if (existed) verifyIdentity(paths, identity);
  else {
    const stage = path.join(paths.releases, `.staging-${randomUUID()}`);
    fs.mkdirSync(stage, { mode: 0o700 });
    try {
      const manifestBytes = readBytes(path.join(paths.source, 'RELEASE.json'), 8 * 1024 * 1024);
      requireValue(sha(manifestBytes) === releaseId, 'PACKAGE_MANIFEST_HASH_MISMATCH', 'The source manifest changed after verification.');
      const manifest = json(manifestBytes, 'RELEASE.json');
      for (const item of manifest.inventory) copyPayload(paths.source, stage, item.path);
      copyPayload(paths.source, stage, 'RELEASE.json');
      verifyPackage({ directory: stage, ...pins });
      verifyPackage({ directory: paths.source, ...pins });
      existingPath(paths.releases);
      requireValue(!fs.existsSync(directory), 'DEPLOYMENT_RELEASE_EXISTS', 'The release directory appeared during staging.');
      fs.renameSync(stage, directory);
      syncDirectory(paths.releases);
    } finally { if (fs.existsSync(stage)) fs.rmSync(stage, { recursive: true, force: true }); }
  }
  if (fs.existsSync(receiptPath)) {
    const recorded = stagedIdentity(paths, releaseId);
    requireValue(['version', 'revision', 'platform', 'manifestSha256', 'relativeDirectory'].every(key => recorded[key] === identity[key]),
      'DEPLOYMENT_RECORD_INVALID', 'The existing staged receipt has a different identity.');
  } else writeNewRecord(receiptPath, { schema: RECEIPT_SCHEMA, ...identity, stagedAt: new Date().toISOString() });
  const diskAfter = checkDiskBudget(paths.root, floor);
  return { status: existed ? 'already-staged' : 'staged', ...identity, directory, verification,
    diskFloorBytes: String(floor), diskFreeBeforeBytes: String(diskBefore), diskFreeAfterBytes: String(diskAfter) };
}

/** Stage exact pinned bytes. Existing releases, projects and running processes are untouched. */
export function stageRelease({ packageDirectory, installRoot, expectedVersion, expectedRevision, expectedPlatform,
  expectedManifestSha256, protectedPaths = [], minFreeBytes = 0 } = {}) {
  requireValue(typeof expectedManifestSha256 === 'string' && HEX64.test(expectedManifestSha256),
    'PACKAGE_MANIFEST_PIN_REQUIRED', 'Installation requires an independently supplied RELEASE.json SHA-256.');
  const floor = diskFloor(minFreeBytes);
  const paths = layout(installRoot, protectedPaths, packageDirectory);
  const pins = { expectedVersion, expectedRevision, expectedPlatform, expectedManifestSha256, requireHostPlatform: true };
  const verification = verifyPackage({ directory: paths.source, ...pins });
  checkDiskBudget(paths.root, floor, BigInt(verification.unpackedBytes) + 1024n * 1024n);
  return withLock(paths, 'stage', () => stageVerified(paths, pins, verification, floor));
}

function currentPointerDigest(paths) {
  try { return sha(readBytes(paths.pointer)); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function switchPointer(paths, observed, identity, expectedCurrentSha256, status) {
  const target = verifyIdentity(paths, identity);
  if (observed.current?.releaseId === identity.releaseId) return { ...observed, status: 'unchanged', verification: target.verification };
  const generation = (observed.pointer?.generation ?? 0) + 1;
  requireValue(Number.isSafeInteger(generation), 'DEPLOYMENT_GENERATION_OVERFLOW', 'The deployment generation cannot advance.');
  const next = { ...(observed.pointer || {}), schema: POINTER_SCHEMA, generation,
    current: { ...identity }, previous: observed.current ? { ...observed.current } : null,
    entry: path.join(target.directory, 'bin', 'nomera-shift.mjs'), version: identity.version, revision: identity.revision,
    platform: identity.platform, archiveSha256: status === 'adopted' ? observed.pointer.archiveSha256 : null,
    updatedAt: new Date().toISOString() };
  const temporary = writeTemporaryRecord(paths.releases, 'current', next);
  try {
    matchPointer({ currentSha256: currentPointerDigest(paths) }, expectedCurrentSha256);
    // One cooperative writer holds .deploy.lock. A failed rename never deletes the old pointer.
    fs.renameSync(temporary, paths.pointer);
    syncDirectory(paths.root);
  } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
  return { ...snapshot(paths), status, verification: target.verification };
}

/** Conditional first install/update. No process enumeration, signals, project migration or profile writes. */
export function activateRelease({ installRoot, releaseId, expectedCurrentSha256, protectedPaths = [] } = {}) {
  expectedPointer(expectedCurrentSha256, true);
  const paths = layout(installRoot, protectedPaths);
  return withLock(paths, 'activate', () => {
    const observed = snapshot(paths);
    matchPointer(observed, expectedCurrentSha256);
    const identity = stagedIdentity(paths, releaseId);
    return switchPointer(paths, observed, identity, expectedCurrentSha256, 'activated');
  });
}

/** Roll back to the recorded previous immutable release, verified again before switching. */
export function rollbackRelease({ installRoot, expectedCurrentSha256, protectedPaths = [] } = {}) {
  expectedPointer(expectedCurrentSha256, false);
  const paths = layout(installRoot, protectedPaths);
  return withLock(paths, 'rollback', () => {
    const observed = snapshot(paths);
    matchPointer(observed, expectedCurrentSha256);
    requireValue(observed.previous, 'NO_ROLLBACK_RELEASE', 'There is no recorded previous release to restore.');
    stagedIdentity(paths, observed.previous.releaseId);
    return switchPointer(paths, observed, observed.previous, expectedCurrentSha256, 'rolled-back');
  });
}


function legacyPointer(bytes, source, pins) {
  const pointer = json(bytes, 'legacy current.json');
  const text = value => typeof value === 'string' && value.trim().length > 0;
  requireValue(object(pointer) && pointer.schemaVersion === 1 && pointer.writingInterface === 'NOMERA Shift' &&
    !['schema', 'current', 'previous', 'generation', 'legacyAdoption'].some(key => Object.hasOwn(pointer, key)) &&
    text(pointer.scope) && text(pointer.taskId) && text(pointer.evidence) && path.isAbsolute(pointer.evidence) &&
    object(pointer.owner) && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(pointer.owner.uuid || '') &&
    text(pointer.owner.name) && HEX64.test(pointer.archiveSha256 || ''),
  'LEGACY_POINTER_INVALID', 'Only an explicit Shift schemaVersion 1 installation pointer can be adopted.');
  for (const key of ['entry', 'nodeExecutable', 'projectRoot', 'profile']) {
    requireValue(text(pointer[key]) && path.isAbsolute(pointer[key]), 'LEGACY_POINTER_INVALID', `Legacy ${key} must be an absolute path.`);
  }
  requireValue(path.relative(path.join(source, 'bin', 'nomera-shift.mjs'), path.resolve(pointer.entry)) === '',
    'LEGACY_ENTRY_MISMATCH', 'The supplied package is not the package named by the existing entry point.');
  requireValue(pointer.version === pins.expectedVersion && pointer.revision === pins.expectedRevision &&
    (pointer.platform === undefined || pointer.platform === pins.expectedPlatform),
  'LEGACY_RELEASE_MISMATCH', 'Adoption must preserve the exact existing version and revision; it cannot perform an upgrade.');
  requireValue(path.relative(path.join(path.resolve(pointer.projectRoot), '.nomera-shift', 'profile.json'), path.resolve(pointer.profile)) === '',
    'LEGACY_POINTER_INVALID', 'The legacy profile must remain the selected project profile.');
  // These are path metadata checks only. Profiles, evidence, tasks and history are never opened.
  existingPath(path.resolve(pointer.nodeExecutable));
  return pointer;
}

/**
 * Explicit same-version migration of a pinned legacy pointer. This is separate from
 * ordinary read/activate: it never guesses a package or claims a different owner.
 * The old code remains in place for live processes and exact manual recovery.
 */
export function adoptLegacyDeployment({ packageDirectory, installRoot, expectedVersion, expectedRevision,
  expectedPlatform, expectedManifestSha256, expectedCurrentSha256, protectedPaths = [], minFreeBytes = 0 } = {}) {
  expectedPointer(expectedCurrentSha256, false);
  const floor = diskFloor(minFreeBytes);
  requireValue(typeof expectedManifestSha256 === 'string' && HEX64.test(expectedManifestSha256),
    'PACKAGE_MANIFEST_PIN_REQUIRED', 'Adoption requires an independently supplied RELEASE.json SHA-256.');
  const paths = layout(installRoot, protectedPaths);
  paths.source = absolute(packageDirectory, 'packageDirectory');
  existingPath(paths.source);
  const pins = { expectedVersion, expectedRevision, expectedPlatform, expectedManifestSha256, requireHostPlatform: true };
  const originalBytes = readBytes(paths.pointer);
  matchPointer({ currentSha256: sha(originalBytes) }, expectedCurrentSha256);
  const legacy = legacyPointer(originalBytes, paths.source, pins);
  const allProtected = [...protectedPaths, legacy.projectRoot, legacy.profile];
  layout(paths.root, allProtected);
  const destination = path.join(paths.releases, expectedManifestSha256);
  if (overlap(paths.source, paths.root)) {
    requireValue(isWithin(paths.releases, paths.source) && path.relative(paths.releases, paths.source) !== '',
      'DEPLOYMENT_PATH_OVERLAP', 'An existing in-place package may be adopted only from its distinct old release directory.');
  }
  requireValue(![destination, paths.receipts, paths.pointer, paths.lock].some(target => overlap(paths.source, target)) &&
    !allProtected.some(target => overlap(paths.source, path.resolve(target))),
  'DEPLOYMENT_PATH_OVERLAP', 'The legacy package overlaps new deployment targets or protected project data.');
  const verification = verifyPackage({ directory: paths.source, ...pins });
  const diskBefore = checkDiskBudget(paths.root, floor, BigInt(verification.unpackedBytes) + 1024n * 1024n);
  return withLock(paths, 'adopt-legacy', () => {
    matchPointer({ currentSha256: currentPointerDigest(paths) }, expectedCurrentSha256);
    layout(paths.root, allProtected);
    existingPath(paths.source);
    const staged = stageVerified(paths, pins, verification, floor);
    const identity = stagedIdentity(paths, staged.releaseId);
    const receiptPath = path.join(paths.receipts, `legacy-adoption-${expectedCurrentSha256}.json`);
    const recovery = { schema: 'shift.legacy-adoption.v1', status: 'prepared',
      originalPointerSha256: expectedCurrentSha256, originalPointerBytes: originalBytes.length,
      originalPointerBase64: originalBytes.toString('base64'), sourceDirectory: paths.source,
      target: identity, preparedAt: new Date().toISOString() };
    if (fs.existsSync(receiptPath)) {
      const existing = json(readBytes(receiptPath, 2 * 1024 * 1024), 'legacy adoption recovery receipt');
      requireValue(existing.schema === recovery.schema && existing.originalPointerSha256 === expectedCurrentSha256 &&
        existing.originalPointerBase64 === recovery.originalPointerBase64 && existing.sourceDirectory === paths.source &&
        existing.target?.releaseId === identity.releaseId,
      'DEPLOYMENT_RECORD_INVALID', 'The existing immutable adoption receipt does not match this recovery record.');
    } else writeNewRecord(receiptPath, recovery);
    const originalPointer = { ...legacy, legacyAdoption: {
      originalPointerSha256: expectedCurrentSha256,
      receipt: path.relative(paths.root, receiptPath).split(path.sep).join('/'),
    } };
    const diskAfter = checkDiskBudget(paths.root, floor);
    const result = switchPointer(paths, { pointer: originalPointer, current: null, previous: null,
      currentSha256: expectedCurrentSha256 }, identity, expectedCurrentSha256, 'adopted');
    return { ...result, adoptionReceiptPath: receiptPath, originalPointerSha256: expectedCurrentSha256, sourceDirectory: paths.source,
      diskFloorBytes: String(floor), diskFreeBeforeBytes: String(diskBefore), diskFreeAfterBytes: String(diskAfter) };
  });
}
