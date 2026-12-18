import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fail, requireValue } from './errors.mjs';
import { noSymlinkPath, checkPathIdentities, isWithin } from './paths.mjs';

const HEX64 = /^[a-f0-9]{64}$/;
const MAX_JSON = 8 * 1024 * 1024;
const MAX_FILE = 64 * 1024 * 1024;
const MAX_BYTES = 256 * 1024 * 1024;
const MAX_FILES = 20000;
const MAX_PACKAGES = 128;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const jsonBytes = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const ordered = items => items.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

function unsupported(condition, message = 'The runtime dependency graph uses an unsupported resolution shape.') {
  requireValue(condition, 'RELEASE_RUNTIME_GRAPH_UNSUPPORTED', message);
}

function declaredRuntime(pkg) {
  requireValue(plainObject(pkg), 'RELEASE_RUNTIME_LOCK_INVALID', 'Committed package metadata must be an object.');
  return ['dependencies', 'optionalDependencies', 'peerDependencies'].some(key =>
    pkg[key] !== undefined && (!plainObject(pkg[key]) || Object.keys(pkg[key]).length > 0));
}

function stableVersion(value) {
  unsupported(typeof value === 'string' && /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(value));
  const parts = value.split('.').map(Number);
  unsupported(parts.every(Number.isSafeInteger));
  return parts;
}

function nodeMinimum(metadata, required = false) {
  unsupported(metadata.engines === undefined || plainObject(metadata.engines));
  const value = metadata.engines?.node;
  if (value === undefined && !required) return null;
  unsupported(typeof value === 'string' && /^>=\s*(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))?$/.test(value),
    'Only simple minimum Node engine constraints are supported.');
  const version = value.replace(/^>=\s*/, '');
  return stableVersion(version.includes('.') ? version : version + '.0.0');
}

function atLeast(actual, minimum) {
  const index = actual.findIndex((number, position) => number !== minimum[position]);
  return index === -1 || actual[index] > minimum[index];
}

function dependencyMap(value) {
  if (value === undefined) return {};
  unsupported(plainObject(value));
  const result = {};
  for (const name of Object.keys(value).sort()) {
    unsupported(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name) &&
      name.split('/').every(part => !['node_modules', '.git', '.nomera-shift'].includes(part)));
    const range = value[name];
    unsupported(typeof range === 'string');
    stableVersion(range.startsWith('^') ? range.slice(1) : range);
    result[name] = range;
  }
  return result;
}

function satisfies(version, range) {
  const actual = stableVersion(version), minimum = stableVersion(range.startsWith('^') ? range.slice(1) : range);
  if (!range.startsWith('^')) return version === range;
  const comparison = actual.findIndex((number, index) => number !== minimum[index]);
  if (comparison !== -1 && actual[comparison] < minimum[comparison]) return false;
  const boundary = minimum[0] !== 0 ? 0 : minimum[1] !== 0 ? 1 : 2;
  return actual.slice(0, boundary + 1).every((number, index) => number === minimum[index]);
}

function supportedMetadata(value, dependencies) {
  unsupported(plainObject(value));
  for (const key of ['optionalDependencies', 'peerDependencies', 'peerDependenciesMeta']) {
    unsupported(value[key] === undefined || (plainObject(value[key]) && Object.keys(value[key]).length === 0));
  }
  for (const key of ['os', 'cpu', 'libc', 'workspaces']) {
    unsupported(value[key] === undefined || (Array.isArray(value[key]) && value[key].length === 0));
  }
  unsupported(!value.link && !value.optional && !value.devOptional && !value.hasInstallScript);
  if (value.resolved !== undefined) {
    let url;
    try { url = new URL(value.resolved); } catch { unsupported(false); }
    unsupported(url.protocol === 'https:' && !url.username && !url.password);
  }
  if (value.scripts !== undefined) {
    unsupported(plainObject(value.scripts));
    for (const hook of ['preinstall', 'install', 'postinstall']) unsupported(!value.scripts[hook]);
  }
  for (const key of ['bundleDependencies', 'bundledDependencies']) {
    const bundled = value[key];
    unsupported(bundled === undefined || typeof bundled === 'boolean' ||
      (Array.isArray(bundled) && bundled.every(name => Object.hasOwn(dependencies, name))));
  }
}

function graphFor(packageJson, packageLockBytes) {
  requireValue(Buffer.isBuffer(packageLockBytes) && packageLockBytes.length <= MAX_JSON,
    'RELEASE_RUNTIME_LOCK_INVALID', 'Runtime dependencies require bounded committed package-lock bytes.');
  let lock;
  try { lock = JSON.parse(packageLockBytes); } catch { fail('RELEASE_RUNTIME_LOCK_INVALID', 'The committed package lock is invalid JSON.'); }
  requireValue(plainObject(lock) && lock.lockfileVersion === 3 && plainObject(lock.packages) && plainObject(lock.packages['']),
    'RELEASE_RUNTIME_LOCK_INVALID', 'Only a complete version-3 package lock is supported.');
  const root = lock.packages[''];
  const minimumNode = nodeMinimum(packageJson, true);
  unsupported(minimumNode[0] >= 24, 'The product must retain its Node 24 or newer baseline.');
  const dependencies = dependencyMap(packageJson.dependencies);
  supportedMetadata(packageJson, dependencies);
  supportedMetadata(root, dependencyMap(root.dependencies));
  requireValue(typeof packageJson.name === 'string' && typeof packageJson.version === 'string' &&
    root.name === packageJson.name && root.version === packageJson.version &&
    (lock.name === undefined || lock.name === packageJson.name) &&
    (lock.version === undefined || lock.version === packageJson.version) &&
    same(dependencies, dependencyMap(root.dependencies)),
  'RELEASE_RUNTIME_LOCK_MISMATCH', 'The committed package and lock root identity or dependencies disagree.');
  const queue = Object.entries(dependencies), selected = new Map();
  for (let index = 0; index < queue.length; index += 1) {
    const [name, range] = queue[index], packagePath = 'node_modules/' + name;
    const entry = lock.packages[packagePath];
    unsupported(plainObject(entry) && entry.dev !== true && (entry.name === undefined || entry.name === name));
    unsupported(satisfies(entry.version, range), 'A locked version does not satisfy its supported exact or caret requirement.');
    if (selected.has(packagePath)) continue;
    unsupported(selected.size < MAX_PACKAGES, 'The runtime package count exceeds the supported bound.');
    const deps = dependencyMap(entry.dependencies);
    supportedMetadata(entry, deps);
    const requiredNode = nodeMinimum(entry);
    unsupported(requiredNode === null || atLeast(minimumNode, requiredNode),
      'A runtime dependency requires Node above the product minimum.');
    unsupported(!Object.keys(lock.packages).some(key => key.startsWith(packagePath + '/node_modules/')));
    requireValue(typeof entry.license === 'string' && entry.license.length > 0 && entry.license.length <= 512 &&
      !/[\x00-\x1f\x7f]/.test(entry.license),
    'RELEASE_RUNTIME_LOCK_INVALID', 'Every selected package needs bounded license metadata.');
    requireValue(entry.integrity === undefined || (typeof entry.integrity === 'string' &&
      /^sha(?:256|384|512)-[A-Za-z0-9+/]+={0,2}$/.test(entry.integrity)),
    'RELEASE_RUNTIME_LOCK_INVALID', 'A lock integrity record must be an explicit supported SRI string.');
    selected.set(packagePath, { path: packagePath, name, version: entry.version, license: entry.license,
      lockIntegrity: entry.integrity ?? null, dependencies: deps, nodeEngine: entry.engines?.node ?? null });
    queue.push(...Object.entries(deps));
  }
  unsupported(selected.size > 0, 'No supported production dependency closure was selected.');
  return { packages: ordered([...selected.values()]), packageLockSha256: sha(packageLockBytes), minimumNode };
}

function descriptor(item) {
  return { path: item.path, name: item.name, version: item.version, license: item.license, lockIntegrity: item.lockIntegrity };
}

function portable(relative) {
  requireValue(typeof relative === 'string' && /^[\x21-\x7e]+$/.test(relative) && !/[\\:<>"|?*]/.test(relative),
    'RELEASE_RUNTIME_PATH_INVALID', 'Runtime entries need portable relative names.');
  const parts = relative.split('/');
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    requireValue(part && part !== '.' && part !== '..' && !/[. ]$/.test(part) &&
      !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part) &&
      !['.git', '.nomera-shift'].includes(part.toLowerCase()) && !(index > 0 && part.toLowerCase() === 'node_modules'),
    'RELEASE_RUNTIME_PATH_INVALID', 'A runtime entry is unsafe or uses unsupported nested modules.');
  }
}

function existing(value, directory) {
  requireValue(typeof value === 'string' && path.isAbsolute(value), 'RELEASE_RUNTIME_PATH_INVALID', 'Runtime inputs require absolute paths.');
  const resolved = path.resolve(value);
  let identities, stat;
  try {
    identities = noSymlinkPath(path.parse(resolved).root, resolved);
    stat = fs.lstatSync(resolved, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT') fail('RELEASE_RUNTIME_PATH_INVALID', 'A required runtime input is absent.');
    throw error;
  }
  requireValue(directory ? stat.isDirectory() : stat.isFile(), 'RELEASE_RUNTIME_PATH_INVALID', 'A runtime input has the wrong filesystem type.');
  return { path: resolved, identities, stat };
}

function physicalWithin(container, target) {
  const held = container.identities.at(-1);
  return target.identities.some(item => item.dev === held.dev && item.ino === held.ino);
}

function separate(left, right) {
  requireValue(!isWithin(left.path, right.path) && !isWithin(right.path, left.path) &&
    !physicalWithin(left, right) && !physicalWithin(right, left),
  'RELEASE_PATH_OVERLAP', 'Runtime inputs and output must use separate physical locations.');
}

const fingerprint = stat => ['dev', 'ino', 'size', 'mode', 'mtimeNs', 'ctimeNs', 'nlink'].map(key => String(stat[key])).join(':');

function readStable(file, { limit = MAX_FILE, retain = false } = {}) {
  const input = existing(file, false), fd = fs.openSync(input.path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    requireValue(before.nlink === 1n, 'RELEASE_RUNTIME_LINK_REFUSED', 'Runtime input files cannot be hardlinked.');
    requireValue(before.isFile() && before.size <= BigInt(limit) &&
      String(before.dev) === input.identities.at(-1).dev && String(before.ino) === input.identities.at(-1).ino,
    'RELEASE_RUNTIME_INPUT_CHANGED', 'A runtime file changed identity or exceeded its bounded size.');
    const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(128 * 1024), chunks = [];
    let bytes = 0;
    for (;;) {
      const length = Math.min(buffer.length, Number(before.size) - bytes + 1);
      const count = fs.readSync(fd, buffer, 0, length, null);
      if (!count) break;
      bytes += count;
      requireValue(BigInt(bytes) <= before.size, 'RELEASE_RUNTIME_INPUT_CHANGED', 'A runtime input grew while reading.');
      hash.update(buffer.subarray(0, count));
      if (retain) chunks.push(Buffer.from(buffer.subarray(0, count)));
    }
    requireValue(fingerprint(before) === fingerprint(fs.fstatSync(fd, { bigint: true })) && BigInt(bytes) === before.size,
      'RELEASE_RUNTIME_INPUT_CHANGED', 'A runtime input changed while reading.');
    checkPathIdentities(input.identities);
    return { bytes, sha256: hash.digest('hex'), mode: before.mode & 0o111n ? 0o755 : 0o644,
      fingerprint: fingerprint(before), identities: input.identities, ...(retain ? { contents: Buffer.concat(chunks) } : {}) };
  } finally { fs.closeSync(fd); }
}

function remember(names, relative, kind) {
  portable(relative);
  const key = relative.toLowerCase(), previous = names.get(key);
  requireValue(!previous || (previous.path === relative && previous.kind === 'directory' && kind === 'directory'),
    'RELEASE_RUNTIME_PATH_COLLISION', 'Runtime paths collide on a supported platform.');
  names.set(key, { path: relative, kind });
}

function directoriesFor(files) {
  const directories = new Set(['']);
  for (const item of files) {
    const parts = item.path.split('/');
    for (let count = 1; count < parts.length; count += 1) directories.add(parts.slice(0, count).join('/'));
  }
  return directories;
}

function validateInventory(value, graph) {
  requireValue(plainObject(value) && value.schemaVersion === 1 && value.kind === 'shift-runtime-dependencies' &&
    HEX64.test(value.packageLockSha256 || '') && Array.isArray(value.packages) && Array.isArray(value.files) &&
    value.files.length > 0 && value.files.length <= MAX_FILES && value.packages.length <= MAX_PACKAGES,
  'RELEASE_RUNTIME_INVENTORY_INVALID', 'The pinned runtime inventory is incomplete or exceeds supported bounds.');
  requireValue(value.packageLockSha256 === graph.packageLockSha256, 'RELEASE_RUNTIME_LOCK_MISMATCH', 'The runtime inventory belongs to different committed lock bytes.');
  const packages = graph.packages.map(descriptor);
  requireValue(value.packages.every(plainObject) &&
    value.packages.every(item => same(Object.keys(item).sort(), ['license', 'lockIntegrity', 'name', 'path', 'version'])) &&
    same(ordered(value.packages.map(descriptor)), packages),
  'RELEASE_RUNTIME_PACKAGE_MISMATCH', 'The runtime package set differs from the committed production closure.');
  const names = new Map(), files = [];
  let total = 0;
  for (const item of value.files) {
    requireValue(plainObject(item) && typeof item.path === 'string' && Number.isSafeInteger(item.bytes) &&
      item.bytes >= 0 && item.bytes <= MAX_FILE && HEX64.test(item.sha256 || '') && [0o644, 0o755].includes(item.mode),
    'RELEASE_RUNTIME_INVENTORY_INVALID', 'A runtime file record is invalid or too large.');
    portable(item.path);
    requireValue(packages.some(pkg => item.path.startsWith(pkg.path + '/')),
      'RELEASE_RUNTIME_TREE_MISMATCH', 'A runtime file is outside the selected production package roots.');
    const parts = item.path.split('/');
    for (let count = 1; count < parts.length; count += 1) remember(names, parts.slice(0, count).join('/'), 'directory');
    remember(names, item.path, 'file');
    total += item.bytes;
    requireValue(total <= MAX_BYTES, 'RELEASE_RUNTIME_INVENTORY_INVALID', 'The runtime payload exceeds its byte bound.');
    files.push({ path: item.path, bytes: item.bytes, sha256: item.sha256, mode: item.mode });
  }
  return ordered(files);
}

function exactDirectory(root, relative) {
  let directory = root.path;
  const ancestors = [];
  for (const part of relative.split('/')) {
    requireValue(fs.readdirSync(directory).includes(part), 'RELEASE_RUNTIME_TREE_MISMATCH', 'A selected package directory is absent or differently cased.');
    directory = path.join(directory, part);
    const held = existing(directory, true);
    ancestors.push({ path: path.relative(root.path, directory).split(path.sep).join('/'),
      identity: 'a:' + held.stat.dev + ':' + held.stat.ino });
  }
  return { path: directory, ancestors };
}

/** Read the complete pinned tree, or only selected packages in an npm-ci tree. */
function scan(root, graph, expectedFiles) {
  const expected = expectedFiles && new Map(expectedFiles.map(item => [item.path, item]));
  const allowedDirectories = expectedFiles && directoriesFor(expectedFiles);
  const names = new Map(), files = [], entries = new Map(), metadata = new Map();
  const metadataPaths = new Set(graph.packages.map(item => item.path + '/package.json'));
  let total = 0, count = 0;
  const walk = (directory, relative) => {
    requireValue(++count <= MAX_FILES * 2, 'RELEASE_RUNTIME_INVENTORY_INVALID', 'The runtime tree exceeds its entry bound.');
    const held = existing(directory, true);
    if (relative) remember(names, relative, 'directory');
    if (allowedDirectories) requireValue(allowedDirectories.has(relative), 'RELEASE_RUNTIME_TREE_MISMATCH', 'An undeclared runtime directory is present.');
    entries.set(relative, 'd:' + fingerprint(held.stat));
    for (const name of fs.readdirSync(directory).sort()) {
      const child = path.join(directory, name), childRelative = relative ? relative + '/' + name : name;
      portable(childRelative);
      const stat = fs.lstatSync(child, { bigint: true });
      requireValue(!stat.isSymbolicLink(), 'SYMLINK_PATH_REFUSED', 'Runtime payloads cannot contain symbolic links or junctions.');
      if (stat.isDirectory()) { walk(child, childRelative); continue; }
      requireValue(stat.isFile(), 'RELEASE_RUNTIME_PATH_INVALID', 'Runtime payloads contain only regular files and directories.');
      requireValue(stat.nlink === 1n, 'RELEASE_RUNTIME_LINK_REFUSED', 'Runtime input files cannot be hardlinked.');
      remember(names, childRelative, 'file');
      requireValue(files.length < MAX_FILES && graph.packages.some(pkg => childRelative.startsWith(pkg.path + '/')),
        'RELEASE_RUNTIME_TREE_MISMATCH', 'A runtime file is outside the selected package set or entry bound.');
      const pin = expected?.get(childRelative);
      if (expected) requireValue(pin, 'RELEASE_RUNTIME_TREE_MISMATCH', 'An undeclared runtime file is present.');
      const read = readStable(child, { limit: metadataPaths.has(childRelative) ? MAX_JSON : MAX_FILE, retain: metadataPaths.has(childRelative) });
      if (pin) requireValue(read.bytes === pin.bytes && read.sha256 === pin.sha256,
        'RELEASE_RUNTIME_FILE_MISMATCH', 'A runtime file differs from its pinned size or digest.');
      total += read.bytes;
      requireValue(total <= MAX_BYTES, 'RELEASE_RUNTIME_INVENTORY_INVALID', 'The runtime payload exceeds its byte bound.');
      files.push({ path: childRelative, bytes: read.bytes, sha256: read.sha256, mode: pin?.mode ?? read.mode,
        sourceAbsolutePath: child, fingerprint: read.fingerprint });
      entries.set(childRelative, 'f:' + read.fingerprint + ':' + read.sha256);
      if (read.contents) metadata.set(childRelative, read.contents);
    }
    checkPathIdentities(held.identities);
    requireValue(fingerprint(fs.lstatSync(directory, { bigint: true })) === fingerprint(held.stat),
      'RELEASE_RUNTIME_INPUT_CHANGED', 'A runtime directory changed during inspection.');
  };
  if (expected) walk(root.path, '');
  else for (const pkg of graph.packages) {
    const selected = exactDirectory(root, pkg.path);
    for (const ancestor of selected.ancestors) {
      if (ancestor.path === pkg.path) continue;
      requireValue(!entries.has(ancestor.path) || entries.get(ancestor.path) === ancestor.identity,
        'RELEASE_RUNTIME_INPUT_CHANGED', 'A selected package ancestor changed during inspection.');
      entries.set(ancestor.path, ancestor.identity);
    }
    walk(selected.path, pkg.path);
  }
  const needed = directoriesFor(files);
  for (const relative of entries.keys()) {
    if (entries.get(relative).startsWith('d:')) requireValue(needed.has(relative),
      'RELEASE_RUNTIME_TREE_MISMATCH', 'Empty or undeclared package directories are unsupported by the file inventory.');
  }
  if (expected) requireValue(files.length === expected.size && [...expected.keys()].every(name => entries.has(name)),
    'RELEASE_RUNTIME_TREE_MISMATCH', 'The runtime tree is missing an inventoried file.');
  checkPathIdentities(root.identities);
  return { files: ordered(files), state: [...entries].sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0), metadata };
}

function validatePackages(tree, graph) {
  for (const pkg of graph.packages) {
    let actual;
    try { actual = JSON.parse(tree.metadata.get(pkg.path + '/package.json')); }
    catch { fail('RELEASE_RUNTIME_PACKAGE_MISMATCH', 'A selected package has no valid root package.json.'); }
    requireValue(plainObject(actual), 'RELEASE_RUNTIME_PACKAGE_MISMATCH', 'A selected package root metadata must be an object.');
    const dependencies = dependencyMap(actual.dependencies);
    supportedMetadata(actual, dependencies);
    const requiredNode = nodeMinimum(actual);
    unsupported(requiredNode === null || atLeast(graph.minimumNode, requiredNode),
      'A runtime package requires Node above the product minimum.');
    requireValue((actual.engines?.node ?? null) === pkg.nodeEngine && actual.name === pkg.name && actual.version === pkg.version && actual.license === pkg.license &&
      same(dependencies, pkg.dependencies),
    'RELEASE_RUNTIME_PACKAGE_MISMATCH', 'A selected package identity or dependency map differs from its committed lock entry.');
    requireValue(tree.files.some(file => file.path.startsWith(pkg.path + '/') && file.bytes > 0 &&
      /^(?:licen[cs]e|copying)(?:[._-][^/]*)?$/i.test(file.path.slice(file.path.lastIndexOf('/') + 1))),
    'RELEASE_RUNTIME_LICENSE_REQUIRED', 'Every selected package must include its license text in the complete file tree.');
  }
}

function inspectWithGraph(graph, payload, guards = []) {
  requireValue(plainObject(payload) && HEX64.test(payload.inventorySha256 || ''),
    'RELEASE_RUNTIME_PIN_REQUIRED', 'A runtime payload requires an independently checked inventory SHA-256.');
  const root = existing(payload.directory, true), inventoryInput = existing(payload.inventoryPath, false);
  separate(root, inventoryInput);
  for (const guard of guards) { separate(root, guard); separate(inventoryInput, guard); }
  const inventoryRead = readStable(inventoryInput.path, { limit: MAX_JSON, retain: true });
  requireValue(inventoryRead.sha256 === payload.inventorySha256, 'RELEASE_RUNTIME_PIN_MISMATCH', 'The runtime inventory differs from the selected pin.');
  let inventory;
  try { inventory = JSON.parse(inventoryRead.contents); } catch { fail('RELEASE_RUNTIME_INVENTORY_INVALID', 'The runtime inventory is invalid JSON.'); }
  const files = validateInventory(inventory, graph), tree = scan(root, graph, files);
  validatePackages(tree, graph);
  const recheck = () => {
    try {
      checkPathIdentities(root.identities); checkPathIdentities(inventoryInput.identities);
      for (const guard of guards) checkPathIdentities(guard.identities);
      const currentInventory = readStable(inventoryInput.path, { limit: MAX_JSON });
      requireValue(currentInventory.sha256 === inventoryRead.sha256 && currentInventory.fingerprint === inventoryRead.fingerprint &&
        same(scan(root, graph, files).state, tree.state), 'RELEASE_RUNTIME_INPUT_CHANGED', 'Runtime inputs changed after inspection.');
    } catch { fail('RELEASE_RUNTIME_INPUT_CHANGED', 'Runtime inputs changed after inspection.'); }
  };
  recheck();
  return { files: tree.files.map(({ fingerprint: unused, ...file }) => file),
    provenance: { inventorySha256: inventoryRead.sha256, packageLockSha256: graph.packageLockSha256, packages: graph.packages.map(descriptor) },
    recheck };
}

export function inspectRuntimePayload({ packageJson, packageLockBytes, payload, sourceDirectory, outputDirectory } = {}) {
  const required = declaredRuntime(packageJson);
  if (!required && payload == null) return null;
  if (required && payload == null) fail('RELEASE_RUNTIME_DEPENDENCIES_REQUIRED', 'A dependency-complete runtime payload is required for this source.');
  requireValue(required, 'RELEASE_RUNTIME_DEPENDENCIES_ABSENT', 'This source does not declare runtime dependencies.');
  const graph = graphFor(packageJson, packageLockBytes);
  const guards = [sourceDirectory, outputDirectory].filter(value => value !== undefined).map(value => existing(value, true));
  return inspectWithGraph(graph, payload, guards);
}

function writeNew(file, bytes, mode = 0o644) {
  const fd = fs.openSync(file, 'wx', mode);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
}

function copyExclusive(file, destination) {
  const source = existing(file.sourceAbsolutePath, false);
  noSymlinkPath(path.parse(destination).root, path.dirname(destination));
  const input = fs.openSync(source.path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  let output;
  try {
    const before = fs.fstatSync(input, { bigint: true });
    requireValue(before.nlink === 1n, 'RELEASE_RUNTIME_LINK_REFUSED', 'Runtime input files cannot be hardlinked.');
    requireValue(fingerprint(before) === file.fingerprint, 'RELEASE_RUNTIME_INPUT_CHANGED', 'A source runtime file changed before copying.');
    output = fs.openSync(destination, 'wx', file.mode);
    const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(128 * 1024);
    let bytes = 0;
    for (;;) {
      const length = Math.min(buffer.length, file.bytes - bytes + 1);
      const count = fs.readSync(input, buffer, 0, length, null);
      if (!count) break;
      bytes += count;
      requireValue(bytes <= file.bytes, 'RELEASE_RUNTIME_INPUT_CHANGED', 'A runtime input grew while copying.');
      hash.update(buffer.subarray(0, count));
      let written = 0;
      while (written < count) {
        const amount = fs.writeSync(output, buffer, written, count - written);
        requireValue(amount > 0, 'RELEASE_RUNTIME_COPY_FAILED', 'The runtime copy did not make write progress.');
        written += amount;
      }
    }
    requireValue(bytes === file.bytes && hash.digest('hex') === file.sha256 &&
      fingerprint(before) === fingerprint(fs.fstatSync(input, { bigint: true })),
    'RELEASE_RUNTIME_INPUT_CHANGED', 'A runtime input changed during copying.');
    checkPathIdentities(source.identities);
    fs.fchmodSync(output, file.mode); fs.fsyncSync(output);
  } finally { if (output !== undefined) fs.closeSync(output); fs.closeSync(input); }
}

function freeBytes(directory) {
  const value = fs.statfsSync(directory, { bigint: true });
  return value.bavail * value.bsize;
}

/** Freeze an existing qualified npm-ci tree. This function never installs, fetches or runs package scripts. */
export function freezeRuntimePayload({ packageJson, packageLockBytes, installedRoot, outputDirectory, minFreeBytes = 0 } = {}) {
  requireValue(declaredRuntime(packageJson), 'RELEASE_RUNTIME_DEPENDENCIES_ABSENT', 'This source does not declare runtime dependencies.');
  const graph = graphFor(packageJson, packageLockBytes);
  const source = existing(installedRoot, true), output = existing(outputDirectory, true);
  separate(source, output);
  const names = ['runtime', 'RUNTIME-INVENTORY.json', 'RUNTIME-INTENT.json', 'RUNTIME-FROZEN.json', 'RUNTIME-FAILED.json'];
  requireValue(!fs.readdirSync(output.path).some(name => names.some(expected => name.toLowerCase() === expected.toLowerCase())),
    'RELEASE_RUNTIME_OUTPUT_EXISTS', 'A previous runtime freeze already occupies this output; preserve its evidence.');
  let floor;
  try {
    if (!((typeof minFreeBytes === 'number' && Number.isSafeInteger(minFreeBytes)) ||
      typeof minFreeBytes === 'bigint' || (typeof minFreeBytes === 'string' && /^[0-9]+$/.test(minFreeBytes)))) throw new Error();
    floor = BigInt(minFreeBytes);
  } catch { fail('RELEASE_RUNTIME_DISK_BUDGET_INVALID', 'minFreeBytes must be a nonnegative integer.'); }
  requireValue(floor >= 0n, 'RELEASE_RUNTIME_DISK_BUDGET_INVALID', 'minFreeBytes must be nonnegative.');
  const tree = scan(source, graph);
  validatePackages(tree, graph);
  const edits = englishZod(tree.files);
  const selected = tree.files.filter(f => edits.get(f.path) !== null);
  const files = selected.map(({ path, bytes, sha256, mode }) => {
    const content = edits.get(path);
    return content ? { path, bytes: content.length, sha256: sha(content), mode } : { path, bytes, sha256, mode };
  });
  const inventory = { schemaVersion: 1, kind: 'shift-runtime-dependencies',
    packageLockSha256: graph.packageLockSha256, packages: graph.packages.map(descriptor), files };
  validateInventory(inventory, graph);
  const inventoryBytes = jsonBytes(inventory), inventorySha256 = sha(inventoryBytes);
  requireValue(inventoryBytes.length <= MAX_JSON, 'RELEASE_RUNTIME_INVENTORY_INVALID', 'The generated runtime inventory exceeds its byte bound.');
  const total = files.reduce((sum, file) => sum + file.bytes, 0);
  const diskBefore = freeBytes(output.path);
  requireValue(diskBefore >= floor + BigInt(total) * 2n + BigInt(inventoryBytes.length) + 1024n * 1024n,
    'RELEASE_RUNTIME_DISK_BUDGET', 'Free space is below the reserve plus runtime staging budget.');
  requireValue(same(scan(source, graph).state, tree.state), 'RELEASE_RUNTIME_INPUT_CHANGED', 'The selected runtime source changed during preflight.');
  checkPathIdentities(output.identities);
  const directory = path.join(output.path, 'runtime'), inventoryPath = path.join(output.path, 'RUNTIME-INVENTORY.json');
  const intentPath = path.join(output.path, 'RUNTIME-INTENT.json'), receiptPath = path.join(output.path, 'RUNTIME-FROZEN.json');
  writeNew(intentPath, jsonBytes({ schemaVersion: 1, status: 'started', at: new Date().toISOString(),
    installedRoot: source.path, directory, inventorySha256, packageLockSha256: graph.packageLockSha256 }), 0o600);
  try {
    fs.mkdirSync(directory);
    for (const file of selected) {
      const destination = path.join(directory, ...file.path.split('/'));
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      if (edits.has(file.path)) writeNew(destination, edits.get(file.path), file.mode);
      else copyExclusive(file, destination);
    }
    requireValue(same(scan(source, graph).state, tree.state), 'RELEASE_RUNTIME_INPUT_CHANGED', 'The selected runtime source changed during copying.');
    writeNew(inventoryPath, inventoryBytes);
    const checked = inspectWithGraph(graph, { directory, inventoryPath, inventorySha256 }, [source]);
    checked.recheck(); checkPathIdentities(output.identities);
    const diskAfter = freeBytes(output.path);
    requireValue(diskAfter >= floor, 'RELEASE_RUNTIME_DISK_BUDGET', 'The runtime freeze did not retain the free-space reserve.');
    const receipt = { schemaVersion: 1, status: 'frozen', at: new Date().toISOString(),
      fileCount: files.length, unpackedBytes: total, inventorySha256, packageLockSha256: graph.packageLockSha256,
      diskFloorBytes: String(floor), diskFreeBeforeBytes: String(diskBefore), diskFreeAfterBytes: String(diskAfter),
      installed: false, published: false, registryReconstructionVerified: false };
    writeNew(receiptPath, jsonBytes(receipt), 0o600);
    return { directory, inventoryPath, inventorySha256, packageLockSha256: graph.packageLockSha256,
      packages: graph.packages.map(descriptor), receipt, receiptPath };
  } catch (error) {
    try { writeNew(path.join(output.path, 'RUNTIME-FAILED.json'), jsonBytes({ schemaVersion: 1,
      status: 'failed', at: new Date().toISOString(), errorCode: error.code || 'RELEASE_RUNTIME_FREEZE_FAILED' }), 0o600); }
    catch {}
    throw error;
  }
}

// Keep the upstream runtime, declarations and MIT notice. Reindex its single English locale.
// Check every original file before selecting a subset, including all upstream development tests.
function englishZod(files) {
  const prefix = 'node_modules/zod/';
  const inventory = files.filter(f => f.path.startsWith(prefix))
    .map(f => [f.path.slice(prefix.length), f.sha256]).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const changes = new Map();
  if (!inventory.length) return changes;
  const digest = createHash('sha256').update(JSON.stringify(inventory)).digest('hex');
  if (digest !== 'a5b78c4af0625019ac05135eb546bae1793ad2a88a065b146ec387abce6d56ca')
    throw new Error('Review the complete Zod distribution before preparing the English bundle.');
  for (const [file] of inventory) {
    if (file.startsWith('src/') && file.includes('/tests/')) changes.set(prefix + file, null);
    const locale = /^(?:src\/)?v4\/locales\/([^./]+)\.(.+)$/.exec(file);
    if (!locale || locale[1] === 'en') continue;
    if (locale[1] !== 'index') {
      changes.set(prefix + file, null);
      continue;
    }
    const index = locale[2] === 'cjs'
      ? '"use strict";\nObject.defineProperty(exports, "__esModule", { value: true });\nexports.en = require("./en.cjs");\n'
      : 'export { default as en } from "./en.' + (locale[2] === 'd.cts' ? 'cjs' : 'js') + '";\n';
    changes.set(prefix + file, Buffer.from(index));
  }
  return changes;
}
