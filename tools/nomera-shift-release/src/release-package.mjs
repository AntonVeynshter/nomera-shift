import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fail, requireValue } from './errors.mjs';
import { noSymlinkPath, checkPathIdentities } from './paths.mjs';

const MANIFEST = 'RELEASE.json';
const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
const MAX_INVENTORY_FILES = 100_000;
const HEX64 = /^[a-f0-9]{64}$/;
const HEX40 = /^[a-f0-9]{40}$/;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const normalized = value => value.normalize('NFC').toLowerCase();

function safeRelative(value) {
  requireValue(typeof value === 'string' && value.length > 0 && value.length <= 4096,
    'PACKAGE_PATH_INVALID', 'A package path must be a nonempty relative POSIX path.');
  const parts = value.split('/');
  for (const part of parts) {
    requireValue(part && part !== '.' && part !== '..' && part.toLowerCase() !== '.nomera-shift' &&
      !/[\\<>:"|?*\u0000-\u001f\u007f]/.test(part) && !/[. ]$/.test(part) &&
      !/^(?:con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(?:\.|$)/i.test(part),
    'PACKAGE_PATH_INVALID', 'A package path is not portable or contains an unsafe component.', { path: value });
  }
  return value;
}

function rememberPath(names, relative, kind) {
  const parts = relative.split('/');
  for (let count = 1; count <= parts.length; count += 1) {
    const spelling = parts.slice(0, count).join('/');
    const key = normalized(spelling);
    const type = count === parts.length ? kind : 'directory';
    const old = names.get(key);
    requireValue(!old || (old.path === spelling && old.type === 'directory' && type === 'directory'),
      'PACKAGE_PATH_COLLISION', 'Package paths collide by type, case or Unicode spelling.', { path: relative });
    names.set(key, { path: spelling, type });
  }
}

function sameStat(left, right) {
  return ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'mode'].every(key => left[key] === right[key]);
}

function stableRead(root, relative, { expectedBytes, collect = false, maxBytes } = {}) {
  const filename = path.join(root, ...relative.split('/'));
  const identities = noSymlinkPath(root, filename);
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    requireValue(before.isFile(), 'PACKAGE_FILE_TYPE', 'Package payloads must be regular files.', { path: relative });
    requireValue(expectedBytes === undefined || before.size === BigInt(expectedBytes),
      'PACKAGE_FILE_SIZE_MISMATCH', 'A package file has the wrong size.', { path: relative });
    requireValue(maxBytes === undefined || before.size <= BigInt(maxBytes),
      'PACKAGE_FILE_TOO_LARGE', 'A package metadata file exceeds its limit.', { path: relative });
    const digest = createHash('sha256');
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const chunks = [];
    let bytes = 0;
    for (;;) {
      const count = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (count === 0) break;
      bytes += count;
      requireValue(bytes <= Number(before.size), 'PACKAGE_CHANGED_DURING_READ', 'A package file grew during verification.', { path: relative });
      digest.update(buffer.subarray(0, count));
      if (collect) chunks.push(Buffer.from(buffer.subarray(0, count)));
    }
    const after = fs.fstatSync(fd, { bigint: true });
    requireValue(sameStat(before, after) && BigInt(bytes) === before.size,
      'PACKAGE_CHANGED_DURING_READ', 'A package file changed during verification.', { path: relative });
    checkPathIdentities(identities);
    return { sha256: digest.digest('hex'), bytes, stat: after, identities,
      ...(collect ? { contents: Buffer.concat(chunks) } : {}) };
  } finally { fs.closeSync(fd); }
}

function parseJson(bytes, label) {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { fail('PACKAGE_JSON_INVALID', 'Package metadata is not valid UTF-8 JSON.', { path: label }); }
}

function inventoryContract(manifest) {
  requireValue(isObject(manifest) && manifest.schemaVersion === 1 && manifest.product === 'NOMERA Shift',
    'PACKAGE_MANIFEST_INVALID', 'Expected a Shift release manifest with schemaVersion 1.');
  requireValue(typeof manifest.version === 'string' && /^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/.test(manifest.version) &&
    HEX40.test(manifest.revision || '') && /^[a-z0-9]+-[a-z0-9]+$/.test(manifest.platform || '') &&
    Number.isSafeInteger(manifest.nodeMajorMinimum) && manifest.nodeMajorMinimum >= 1,
  'PACKAGE_MANIFEST_INVALID', 'The release identity or Node requirement is invalid.');
  requireValue(Array.isArray(manifest.inventory) && manifest.inventory.length > 0 &&
    manifest.inventory.length <= MAX_INVENTORY_FILES,
  'PACKAGE_INVENTORY_INVALID', 'The release must declare a bounded nonempty payload inventory.');
  const names = new Map();
  rememberPath(names, MANIFEST, 'file');
  const files = new Map();
  let payloadBytes = 0;
  for (const item of manifest.inventory) {
    requireValue(isObject(item) && Number.isSafeInteger(item.bytes) && item.bytes >= 0 && HEX64.test(item.sha256 || ''),
      'PACKAGE_INVENTORY_INVALID', 'Each inventory record needs a path, safe byte count and SHA-256.');
    const relative = safeRelative(item.path);
    rememberPath(names, relative, 'file');
    files.set(relative, { path: relative, bytes: item.bytes, sha256: item.sha256 });
    payloadBytes += item.bytes;
    requireValue(Number.isSafeInteger(payloadBytes), 'PACKAGE_INVENTORY_INVALID', 'The package byte total is too large.');
  }
  const sqliteOnly = Object.hasOwn(manifest, 'storage');
  if (sqliteOnly) {
    requireValue(isObject(manifest.storage) && Object.keys(manifest.storage).length === 1 && manifest.storage.adapter === 'sqlite' &&
      !Object.hasOwn(manifest, 'helper') && manifest.nodeMajorMinimum >= 24,
    'PACKAGE_STORAGE_INVALID', 'A SQLite-only release must explicitly declare SQLite without a native helper and require Node 24 or later.');
    for (const required of ['package.json', 'bin/nomera-shift.mjs', 'src/version.mjs', 'bin/nomera-shift-mcp.mjs', 'src/store.mjs', 'src/sqlite-client.mjs']) {
      requireValue(files.has(required), 'PACKAGE_INVENTORY_INVALID', 'The SQLite runtime is absent from the complete inventory.', { path: required });
    }
    requireValue(![...files.keys()].some(file => /^(?:vendor|native)\/beads-helper(?:\/|$)/.test(file.toLowerCase()) || file.toLowerCase() === 'src/beads-client.mjs'),
      'PACKAGE_STORAGE_INVALID', 'A SQLite-only inventory must not contain the retired Beads backend or helper.');
  } else {
    // Existing selected releases are still verified by the original strict helper contract.
    requireValue(isObject(manifest.helper) && HEX64.test(manifest.helper.sha256 || ''),
      'PACKAGE_HELPER_INVALID', 'The release must identify its native helper.');
    safeRelative(manifest.helper.file);
    const helper = files.get(manifest.helper.file);
    requireValue(helper && helper.sha256 === manifest.helper.sha256,
      'PACKAGE_HELPER_INVALID', 'The native helper is not pinned in the payload inventory.');
    for (const required of ['package.json', 'bin/nomera-shift.mjs', 'src/version.mjs', 'vendor/beads-helper/manifest.json']) {
      requireValue(files.has(required), 'PACKAGE_INVENTORY_INVALID', 'A required runtime file is absent from the inventory.', { path: required });
    }
  }
  return { names, files, payloadBytes, sqliteOnly };
}

function observeTree(root) {
  const records = [];
  const identities = [];
  const names = new Map();
  function visit(directory, prefix) {
    const before = fs.lstatSync(directory, { bigint: true });
    requireValue(before.isDirectory() && !before.isSymbolicLink(), 'SYMLINK_PATH_REFUSED', 'Package directories must not be links.');
    identities.push({ path: directory, dev: String(before.dev), ino: String(before.ino) });
    const entries = fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      const relative = safeRelative(prefix ? prefix + '/' + entry.name : entry.name);
      const filename = path.join(directory, entry.name);
      const stat = fs.lstatSync(filename, { bigint: true });
      requireValue(!stat.isSymbolicLink(), 'SYMLINK_PATH_REFUSED', 'A package must not contain links or junctions.', { path: relative });
      const type = stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'other';
      requireValue(type !== 'other', 'PACKAGE_FILE_TYPE', 'A package contains an unsupported filesystem entry.', { path: relative });
      rememberPath(names, relative, type);
      records.push({ path: relative, type, dev: String(stat.dev), ino: String(stat.ino) });
      requireValue(records.length <= MAX_INVENTORY_FILES * 8, 'PACKAGE_INVENTORY_INVALID', 'The package tree exceeds its entry limit.');
      if (type === 'directory') visit(filename, relative);
    }
    const after = fs.lstatSync(directory, { bigint: true });
    requireValue(sameStat(before, after), 'PACKAGE_CHANGED_DURING_READ', 'A package directory changed during inspection.');
  }
  visit(root, '');
  return { records, identities };
}

function exactTree(tree, contract) {
  const actualFiles = new Set(tree.records.filter(item => item.type === 'file').map(item => item.path));
  const expectedFiles = new Set([MANIFEST, ...contract.files.keys()]);
  const missing = [...expectedFiles].filter(file => !actualFiles.has(file));
  const unexpected = tree.records.filter(item => !contract.names.has(normalized(item.path))).map(item => item.path);
  requireValue(missing.length === 0 && unexpected.length === 0,
    'PACKAGE_INVENTORY_MISMATCH', 'The extracted directory does not match the complete release inventory.',
    { missingCount: missing.length, unexpectedCount: unexpected.length, missing: missing.slice(0, 128), unexpected: unexpected.slice(0, 128) });
}

/**
 * Verify a previously extracted release without writing, launching or changing project state.
 * RELEASE.json uses the existing pilot inventory schema and excludes itself.
 * A foreign target may be inspected; installation requires requireHostPlatform:true.
 * The caller should supply a trusted manifest digest from its archive/receipt.
 */
function verifyExtractedPackage({
  directory, expectedVersion, expectedRevision, expectedPlatform, expectedManifestSha256,
  hostPlatform = process.platform + '-' + process.arch, requireHostPlatform = false,
} = {}) {
  requireValue(typeof directory === 'string' && path.isAbsolute(directory),
    'PACKAGE_DIRECTORY_INVALID', 'Choose an absolute extracted-package directory.');
  requireValue(typeof expectedVersion === 'string' && expectedVersion.length > 0 && HEX40.test(expectedRevision || '') &&
    /^[a-z0-9]+-[a-z0-9]+$/.test(expectedPlatform || '') &&
    typeof hostPlatform === 'string' && /^[a-z0-9]+-[a-z0-9]+$/.test(hostPlatform) &&
    typeof requireHostPlatform === 'boolean' &&
    (expectedManifestSha256 === undefined || HEX64.test(expectedManifestSha256)),
  'PACKAGE_EXPECTATION_INVALID', 'Expected release identity and optional SHA-256 must be explicit and valid.');
  const root = path.resolve(directory);
  const rootIdentities = noSymlinkPath(path.parse(root).root, root);
  const manifestRead = stableRead(root, MANIFEST, { collect: true, maxBytes: MAX_MANIFEST_BYTES });
  requireValue(expectedManifestSha256 === undefined || manifestRead.sha256 === expectedManifestSha256,
    'PACKAGE_MANIFEST_PIN_MISMATCH', 'The release manifest differs from its trusted digest.');
  const manifest = parseJson(manifestRead.contents, MANIFEST);
  const contract = inventoryContract(manifest);
  requireValue(manifest.version === expectedVersion && manifest.revision === expectedRevision && manifest.platform === expectedPlatform,
    'PACKAGE_IDENTITY_MISMATCH', 'The package identity differs from the selected release.');
  const actualHost = process.platform + '-' + process.arch;
  const hostCompatible = manifest.platform === hostPlatform;
  requireValue(!requireHostPlatform || (hostCompatible && hostPlatform === actualHost),
    'PACKAGE_HOST_MISMATCH', 'The package target does not match this installation host.', { platform: manifest.platform, hostPlatform: actualHost });
  requireValue(!requireHostPlatform || Number(process.versions.node.split('.')[0]) >= manifest.nodeMajorMinimum,
    'PACKAGE_NODE_UNSUPPORTED', 'The running Node version is below the release requirement.');

  const firstTree = observeTree(root);
  exactTree(firstTree, contract);
  const reads = new Map();
  for (const item of contract.files.values()) {
    const collect = item.path === 'package.json' || (!contract.sqliteOnly && item.path === 'vendor/beads-helper/manifest.json');
    const read = stableRead(root, item.path, { expectedBytes: item.bytes, collect, ...(collect ? { maxBytes: MAX_MANIFEST_BYTES } : {}) });
    requireValue(read.sha256 === item.sha256, 'PACKAGE_FILE_HASH_MISMATCH', 'A package file differs from its declared SHA-256.', { path: item.path });
    reads.set(item.path, read);
  }
  const packageJson = parseJson(reads.get('package.json').contents, 'package.json');
  requireValue(packageJson.version === manifest.version, 'PACKAGE_VERSION_MISMATCH', 'package.json disagrees with the release version.');
  if (!contract.sqliteOnly) {
    const helperManifest = parseJson(reads.get('vendor/beads-helper/manifest.json').contents, 'vendor/beads-helper/manifest.json');
    const binary = helperManifest?.binaries?.[manifest.platform];
    requireValue(helperManifest?.schemaVersion === 1 && binary &&
      typeof binary.file === 'string' && /^[a-z0-9-]+\/nomera-shift-beads(?:\.exe)?$/.test(binary.file) &&
      'vendor/beads-helper/' + binary.file === manifest.helper.file && binary.sha256 === manifest.helper.sha256 &&
      helperManifest.beadsVersion === manifest.helper.beadsVersion && helperManifest.beadsRevision === manifest.helper.beadsRevision,
    'PACKAGE_HELPER_MISMATCH', 'The runtime helper manifest disagrees with the release helper.');
    if (requireHostPlatform && process.platform !== 'win32') {
      requireValue((reads.get(manifest.helper.file).stat.mode & 0o111n) !== 0n,
        'PACKAGE_HELPER_NOT_EXECUTABLE', 'The installed native helper has no executable permission.');
    }
  }

  const finalManifest = stableRead(root, MANIFEST, { expectedBytes: manifestRead.bytes });
  requireValue(finalManifest.sha256 === manifestRead.sha256 && sameStat(finalManifest.stat, manifestRead.stat),
    'PACKAGE_CHANGED_DURING_READ', 'The release manifest changed during verification.');
  for (const [relative, read] of reads) {
    checkPathIdentities(read.identities);
    const now = fs.lstatSync(path.join(root, ...relative.split('/')), { bigint: true });
    requireValue(sameStat(read.stat, now), 'PACKAGE_CHANGED_DURING_READ', 'A verified payload changed during inspection.', { path: relative });
  }
  const secondTree = observeTree(root);
  exactTree(secondTree, contract);
  requireValue(JSON.stringify(firstTree.records) === JSON.stringify(secondTree.records),
    'PACKAGE_CHANGED_DURING_READ', 'The package tree changed during verification.');
  checkPathIdentities(firstTree.identities);
  checkPathIdentities(rootIdentities);
  const inventory = [...contract.files.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return {
    status: 'verified', version: manifest.version, revision: manifest.revision, platform: manifest.platform,
    hostPlatform, hostCompatible, nodeMajorMinimum: manifest.nodeMajorMinimum,
    manifestSha256: manifestRead.sha256, externalManifestPin: expectedManifestSha256 !== undefined,
    payloadInventorySha256: sha(Buffer.from(JSON.stringify(inventory))),
    payloadFileCount: contract.files.size, fileCount: contract.files.size + 1,
    unpackedBytes: contract.payloadBytes + manifestRead.bytes,
    ...(contract.sqliteOnly ? { storage: { ...manifest.storage } } : { helper: { ...manifest.helper } }),
  };
}

export function verifyPackage(options) {
  try { return verifyExtractedPackage(options); }
  catch (error) {
    if (error?.name === 'ShiftError') throw error;
    fail('PACKAGE_READ_FAILED', 'The package could not be inspected completely.', { cause: error?.code || 'UNKNOWN' });
  }
}
