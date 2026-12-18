import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fail, requireValue } from './errors.mjs';
import { noSymlinkPath, checkPathIdentities, isWithin } from './paths.mjs';
import { verifyPackage } from './release-package.mjs';
import { inspectRuntimePayload, freezeRuntimePayload } from './release-runtime.mjs';

const HEX40 = /^[a-f0-9]{40}$/;
const HEX64 = /^[a-f0-9]{64}$/;
const MAX_SOURCE_BYTES = 64 * 1024 * 1024;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const sort = files => files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const jsonBytes = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');

export function plainPath(value, directory) {
  requireValue(typeof value === 'string' && path.isAbsolute(value), 'RELEASE_PATH_INVALID', 'Release inputs must use absolute paths.');
  const resolved = path.resolve(value);
  const identities = noSymlinkPath(path.parse(resolved).root, resolved);
  const stat = fs.lstatSync(resolved);
  requireValue(directory ? stat.isDirectory() : stat.isFile(), 'RELEASE_PATH_INVALID', 'A release input has the wrong filesystem type.');
  return { path: resolved, identities, stat };
}

export function physicallyWithin(container, target) {
  const held = container.identities.at(-1);
  return target.identities.some(identity => identity.dev === held.dev && identity.ino === held.ino);
}

export function portableSourcePath(value) {
  requireValue(typeof value === 'string' && /^[\x21-\x7e]+$/.test(value) && !/[\\:<>"|?*]/.test(value), 'RELEASE_SOURCE_PATH_INVALID', 'Source entries must have portable relative names.');
  for (const part of value.split('/')) {
    requireValue(part && part !== '.' && part !== '..' && !/[. ]$/.test(part) &&
      !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part) &&
      part.toLowerCase() !== '.nomera-shift' && part.toLowerCase() !== '.git',
    'RELEASE_SOURCE_PATH_INVALID', 'A source entry is unsafe or contains private project state.', { path: value });
  }
}

function fileDigest(filename) {
  const input = plainPath(filename, false);
  const fd = fs.openSync(input.path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(128 * 1024);
    let bytes = 0;
    for (;;) {
      const n = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!n) break;
      bytes += n;
      requireValue(BigInt(bytes) <= before.size, 'RELEASE_INPUT_CHANGED', 'An input grew while hashing.');
      hash.update(buffer.subarray(0, n));
    }
    const after = fs.fstatSync(fd, { bigint: true });
    requireValue(['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'mode'].every(k => before[k] === after[k]) &&
      BigInt(bytes) === before.size, 'RELEASE_INPUT_CHANGED', 'An input changed while hashing.');
    checkPathIdentities(input.identities);
    return { bytes, sha256: hash.digest('hex') };
  } finally { fs.closeSync(fd); }
}

function gitReader(executable, repository) {
  return args => {
    const result = spawnSync(executable, ['--no-optional-locks', '-C', repository, ...args],
      { shell: false, windowsHide: true, encoding: null, maxBuffer: MAX_SOURCE_BYTES });
    requireValue(!result.error && result.status === 0 && !result.signal,
      'RELEASE_GIT_FAILED', 'An exact-revision Git read failed.', { command: args[0], exitCode: result.status, cause: result.error?.code || null });
    return result.stdout;
  };
}

export function validatePortableRecords(records, collisionCode = 'RELEASE_SOURCE_PATH_COLLISION') {
  const names = new Map();
  for (const item of records) {
    portableSourcePath(item.path);
    const parts = item.path.split('/');
    for (let n = 1; n <= parts.length; n += 1) {
      const name = parts.slice(0, n).join('/'), key = name.toLowerCase();
      const kind = n === parts.length ? 'file' : 'directory', prior = names.get(key);
      requireValue(!prior || (prior.name === name && prior.kind === 'directory' && kind === 'directory'),
        collisionCode, 'Release payload paths collide on a supported platform.', { path: item.path });
      names.set(key, { name, kind });
    }
  }
  return names;
}

function sourceTree(git, revision) {
  const records = git(['ls-tree', '-r', '-z', '--full-tree', revision]).toString('utf8').split('\0').filter(Boolean).map(line => {
    const match = /^(100644|100755) blob ([a-f0-9]{40})\t([^\r\n]+)$/.exec(line);
    requireValue(match, 'RELEASE_SOURCE_TYPE_UNSUPPORTED', 'Only regular tracked Git blobs can enter a release.');
    portableSourcePath(match[3]);
    return { path: match[3], mode: match[1] === '100755' ? 0o755 : 0o644, gitBlob: match[2] };
  });
  const names = validatePortableRecords(records);
  requireValue(!names.has('release.json'), 'RELEASE_SOURCE_MANIFEST_CONFLICT', 'RELEASE.json is generated from the selected immutable source.');
  return sort(records);
}

export function writeNew(file, bytes, mode = 0o644) {
  const fd = fs.openSync(file, 'wx', mode);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
}

function copyPinnedFile(filename, destination, expected, mode) {
  const input = plainPath(filename, false);
  const sourceFd = fs.openSync(input.path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  let destinationFd;
  try {
    const before = fs.fstatSync(sourceFd, { bigint: true });
    requireValue(before.isFile() && before.size === BigInt(expected.bytes),
      'RELEASE_INPUT_CHANGED', 'A copy input no longer has the selected size.');
    destinationFd = fs.openSync(destination, 'wx', mode);
    const digest = createHash('sha256'), buffer = Buffer.allocUnsafe(128 * 1024);
    let copied = 0;
    for (;;) {
      const count = fs.readSync(sourceFd, buffer, 0, Math.min(buffer.length, expected.bytes - copied + 1), null);
      if (!count) break;
      requireValue(copied + count <= expected.bytes, 'RELEASE_INPUT_CHANGED', 'A copy input grew beyond its selected size.');
      digest.update(buffer.subarray(0, count));
      let written = 0;
      while (written < count) {
        const n = fs.writeSync(destinationFd, buffer, written, count - written, null);
        requireValue(n > 0, 'RELEASE_COPY_FAILED', 'An exclusive payload write made no progress.');
        written += n;
      }
      copied += count;
    }
    const after = fs.fstatSync(sourceFd, { bigint: true });
    requireValue(copied === expected.bytes && digest.digest('hex') === expected.sha256 &&
      ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'mode'].every(key => before[key] === after[key]),
      'RELEASE_INPUT_CHANGED', 'A copy input changed from its selected bytes or identity.');
    checkPathIdentities(input.identities);
    fs.fsyncSync(destinationFd);
  } finally {
    if (destinationFd !== undefined) fs.closeSync(destinationFd);
    fs.closeSync(sourceFd);
  }
  fs.chmodSync(destination, mode);
}

export function freeBytes(directory) {
  const stat = fs.statfsSync(directory, { bigint: true });
  return stat.bavail * stat.bsize;
}

/**
 * Build a SQLite-only release from exact Git blobs and their production dependencies.
 * No fetch, task mutation, installation, client start, release publication or
 * deletion occurs. Qualification claims must come from the integrating caller.
 * A failed attempt is retained and cannot be overwritten by a repeated call.
 */
export function prepareRelease(options = {}) {
  const { revision, version, platform, qualification = { status: 'not_run_for_this_release' }, archiveWriter } = options;
  requireValue(HEX40.test(revision || '') && /^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/.test(version || '') &&
    /^[a-z0-9]+-[a-z0-9]+$/.test(platform || ''), 'RELEASE_IDENTITY_INVALID', 'Choose a full commit, version and target platform.');
  const source = plainPath(options.sourceRepo, true), gitExecutable = plainPath(options.gitExecutable, false);
  requireValue(options.helperBinary === undefined, 'RELEASE_LEGACY_HELPER_RETIRED', 'SQLite-only releases do not accept a Beads helper input.');
  const output = plainPath(options.outputDirectory, true);
  requireValue(!isWithin(source.path, output.path) && !isWithin(output.path, source.path) &&
    !physicallyWithin(source, output) && !physicallyWithin(output, source),
    'RELEASE_PATH_OVERLAP', 'The output directory must be separate from source and native inputs.');
  requireValue(qualification && typeof qualification === 'object' && !Array.isArray(qualification),
    'RELEASE_QUALIFICATION_INVALID', 'Qualification must be an explicit object or the default not-run state.');
  let floor;
  try { floor = BigInt(options.minFreeBytes ?? 0); } catch { fail('RELEASE_DISK_BUDGET_INVALID', 'minFreeBytes must be a nonnegative integer.'); }
  requireValue(floor >= 0n, 'RELEASE_DISK_BUDGET_INVALID', 'minFreeBytes must be nonnegative.');
  let writerInput;
  if (archiveWriter !== undefined) {
    requireValue(archiveWriter && HEX64.test(archiveWriter.sha256 || ''), 'RELEASE_WRITER_PIN_REQUIRED', 'The archive writer needs its independently checked SHA-256.');
    writerInput = plainPath(archiveWriter.path, false);
    requireValue(!isWithin(output.path, writerInput.path) && !physicallyWithin(output, writerInput),
      'RELEASE_PATH_OVERLAP', 'The archive writer must remain outside the output directory.');
    requireValue(fileDigest(writerInput.path).sha256 === archiveWriter.sha256, 'RELEASE_WRITER_PIN_MISMATCH', 'The archive writer differs from the selected binary.');
  }
  const git = gitReader(gitExecutable.path, source.path);
  requireValue(git(['rev-parse', '--verify', revision + '^{commit}']).toString('utf8').trim() === revision,
    'RELEASE_COMMIT_INVALID', 'The selected revision must be the exact commit object.');
  const tree = git(['rev-parse', revision + '^{tree}']).toString('utf8').trim();
  const seconds = Number(git(['show', '-s', '--format=%ct', revision]).toString('utf8').trim());
  requireValue(Number.isSafeInteger(seconds) && seconds >= 315532800 && seconds <= 4354819199,
    'RELEASE_TIMESTAMP_INVALID', 'The source commit timestamp must fit the portable ZIP date range.');
  const timestamp = new Date(seconds * 1000).toISOString().replace('.000Z', 'Z');
  // The demo and the long handoff test use the same three runtime programs.
  // Keep older revisions without the demo eligible. Never include the rest of test/.
  const tracked = sourceTree(git, revision);
  const demoFiles = new Set(tracked.some(item => item.path === 'src/shift-example.mjs')
    ? ['prepare-data', 'workload', 'verify-result'].map(name => 'test/fixtures/handoff/' + name + '.mjs') : []);
  const records = tracked.filter(item => !item.path.startsWith('test/') || demoFiles.has(item.path)), buffers = new Map();
  let totalSourceBytes = 0;
  for (const item of records) {
    const bytes = git(['cat-file', 'blob', item.gitBlob]);
    totalSourceBytes += bytes.length;
    requireValue(totalSourceBytes <= MAX_SOURCE_BYTES, 'RELEASE_SOURCE_TOO_LARGE', 'Tracked source exceeds the release source budget.');
    buffers.set(item.path, bytes);
    Object.assign(item, { bytes: bytes.length, sha256: sha(bytes) });
  }
  for (const required of ['package.json', 'bin/nomera-shift.mjs', 'bin/nomera-shift-mcp.mjs', 'src/version.mjs', 'src/store.mjs', 'src/sqlite-client.mjs', ...demoFiles]) {
    requireValue(buffers.has(required), 'RELEASE_SOURCE_INCOMPLETE', 'The commit lacks a required runtime file.', { path: required });
  }
  requireValue(!records.some(item => /^(?:vendor|native)\/beads-helper(?:\/|$)/.test(item.path.toLowerCase()) || item.path.toLowerCase() === 'src/beads-client.mjs'),
    'RELEASE_LEGACY_HELPER_RETIRED', 'SQLite-only source must not contain the retired Beads backend or helper.');
  let pkg;
  try { pkg = JSON.parse(buffers.get('package.json')); }
  catch { fail('RELEASE_SOURCE_JSON_INVALID', 'Committed package metadata is invalid JSON.'); }
  requireValue(pkg.name === 'nomera-shift' && pkg.version === version, 'RELEASE_VERSION_MISMATCH', 'package.json disagrees with the selected release.');
  const runtime = inspectRuntimePayload({ packageJson: pkg, packageLockBytes: buffers.get('package-lock.json'),
    payload: options.runtimePayload, sourceDirectory: source.path, outputDirectory: output.path });
  const versionExport = /export\s+const\s+VERSION\s*=\s*['"]([^'"]+)['"]/.exec(buffers.get('src/version.mjs').toString('utf8'));
  requireValue(versionExport?.[1] === version, 'RELEASE_VERSION_MISMATCH', 'The committed runtime version disagrees with the selected release.');
  const nodeRequirement = /^>=\s*([0-9]+)$/.exec(pkg.engines?.node || '');
  requireValue(nodeRequirement && Number(nodeRequirement[1]) >= 24, 'RELEASE_NODE_REQUIREMENT_INVALID', 'The source must declare its supported minimum Node major.');
  const storage = { adapter: 'sqlite' };
  const runtimeFiles = runtime?.files || [];
  validatePortableRecords([...records, ...runtimeFiles], 'RELEASE_PAYLOAD_PATH_COLLISION');
  const payload = sort([...records.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })),
    ...runtimeFiles.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 }))]);
  const manifest = { schemaVersion: 1, product: 'NOMERA Shift', version, revision, sourceTree: tree, platform,
    nodeMajorMinimum: Number(nodeRequirement[1]), sourceTimestamp: timestamp, storage,
    ...(runtime ? { runtime: runtime.provenance } : {}),
    inventoryScope: 'All payload files except this manifest. Complete unpacked inventory accompanies the artifact.',
    qualification, modelTrial: { status: 'not_run_for_this_release' }, realProjectUse: { status: 'not_run_for_this_release' }, inventory: payload };
  const manifestBytes = jsonBytes(manifest), manifestSha256 = sha(manifestBytes);
  const files = sort([...records.map(({ path, bytes, sha256, mode }) => ({ path, bytes, sha256, mode })),
    ...runtimeFiles.map(({ path, bytes, sha256, mode }) => ({ path, bytes, sha256, mode })),
    { path: 'RELEASE.json', bytes: manifestBytes.length, sha256: manifestSha256, mode: 0o644 }]);
  const inventory = { schemaVersion: 1, kind: 'complete-predeclared-unpacked-inventory', version, revision, platform,
    fileCount: files.length, unpackedBytes: files.reduce((n, file) => n + file.bytes, 0), files };
  const inventoryBytes = jsonBytes(inventory), inventorySha256 = sha(inventoryBytes);
  const stem = 'nomera-shift-' + version + '-' + platform + '-' + revision.slice(0, 12);
  const releaseDirectory = path.join(output.path, stem), archive = path.join(output.path, stem + '.zip');
  const inventoryPath = path.join(output.path, stem + '-INVENTORY.json');
  const receiptPath = path.join(output.path, stem + '-PREPARED.json');
  const deliveryPath = path.join(output.path, stem + '-DELIVERY.json');
  const intentPath = path.join(output.path, stem + '-INTENT.json');
  const writerStdout = path.join(output.path, stem + '-writer.stdout.json'), writerStderr = path.join(output.path, stem + '-writer.stderr.txt');
  const failurePath = path.join(output.path, stem + '-FAILED.json');
  for (const file of [releaseDirectory, archive, inventoryPath, receiptPath, deliveryPath, intentPath, writerStdout, writerStderr, failurePath]) {
    requireValue(!fs.existsSync(file), 'RELEASE_OUTPUT_EXISTS', 'A previous attempt already occupies this output; inspect its retained evidence.', { path: file });
  }
  const diskBefore = freeBytes(output.path);
  requireValue(diskBefore >= floor + BigInt(inventory.unpackedBytes) * 3n + 1024n * 1024n,
    'RELEASE_DISK_BUDGET', 'Free space is below the configured reserve plus staging and archive budget.');
  checkPathIdentities(source.identities); checkPathIdentities(output.identities);
  writeNew(intentPath, jsonBytes({ schemaVersion: 1, status: 'started', at: new Date().toISOString(),
    version, revision, platform, sourceTree: tree, manifestSha256, inventorySha256,
    releaseDirectory, archive: writerInput ? archive : null, diskFloorBytes: String(floor) }), 0o600);
  try {
    writeNew(inventoryPath, inventoryBytes);
    fs.mkdirSync(releaseDirectory);
    for (const item of records) {
      const destination = path.join(releaseDirectory, ...item.path.split('/'));
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      writeNew(destination, buffers.get(item.path), item.mode);
    }
    for (const item of runtimeFiles) {
      const destination = path.join(releaseDirectory, ...item.path.split('/'));
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      copyPinnedFile(item.sourceAbsolutePath, destination, item, item.mode);
    }
    runtime?.recheck();
    writeNew(path.join(releaseDirectory, 'RELEASE.json'), manifestBytes);
    const verification = verifyPackage({ directory: releaseDirectory, expectedVersion: version,
      expectedRevision: revision, expectedPlatform: platform, expectedManifestSha256: manifestSha256 });
    let archiveResult = null;
    if (writerInput) {
      const args = ['--root', releaseDirectory, '--archive', archive, '--inventory', inventoryPath,
        '--inventory-sha256', inventorySha256, '--timestamp', timestamp];
      let stdout, stderr, child;
      try {
        stdout = fs.openSync(writerStdout, 'wx', 0o600); stderr = fs.openSync(writerStderr, 'wx', 0o600);
        child = spawnSync(writerInput.path, args, { shell: false, windowsHide: true, stdio: ['ignore', stdout, stderr] });
        fs.fsyncSync(stdout); fs.fsyncSync(stderr);
      } finally { if (stdout !== undefined) fs.closeSync(stdout); if (stderr !== undefined) fs.closeSync(stderr); }
      requireValue(!child.error && !child.signal && child.status === 0, 'RELEASE_ARCHIVE_FAILED',
        'The archive writer did not finish successfully; retain and inspect this attempt.', { stdout: writerStdout, stderr: writerStderr, exitCode: child.status });
      try { archiveResult = JSON.parse(fs.readFileSync(writerStdout, 'utf8')); }
      catch { fail('RELEASE_ARCHIVE_RESULT_INVALID', 'The archive writer returned invalid JSON.', { stdout: writerStdout }); }
      const digest = fileDigest(archive);
      requireValue(archiveResult.status === 'verified' && archiveResult.fileCount === inventory.fileCount &&
        archiveResult.inventorySha256 === inventorySha256 && archiveResult.archiveSha256 === digest.sha256,
      'RELEASE_ARCHIVE_RESULT_INVALID', 'The ZIP readback does not match the selected inventory and actual archive.');
      requireValue(fileDigest(writerInput.path).sha256 === archiveWriter.sha256,
        'RELEASE_WRITER_PIN_MISMATCH', 'The archive writer changed during packaging.');
      archiveResult = { ...archiveResult, archiveBytes: digest.bytes };
    }
    verifyPackage({ directory: releaseDirectory, expectedVersion: version, expectedRevision: revision,
      expectedPlatform: platform, expectedManifestSha256: manifestSha256 });
    runtime?.recheck();
    requireValue(fileDigest(inventoryPath).sha256 === inventorySha256, 'RELEASE_INPUT_CHANGED', 'The inventory changed during packaging.');
    checkPathIdentities(source.identities); checkPathIdentities(output.identities);
    const diskAfter = freeBytes(output.path);
    requireValue(diskAfter >= floor, 'RELEASE_DISK_BUDGET', 'The configured free-space reserve was not retained.');
    if (archiveResult) {
      writeNew(deliveryPath, jsonBytes({ schemaVersion: 1, product: 'NOMERA Shift', version, revision, platform, timestamp,
        nodeMajorMinimum: manifest.nodeMajorMinimum, manifestSha256,
        archive: { file: path.basename(archive), sha256: archiveResult.archiveSha256, bytes: archiveResult.archiveBytes },
        inventory: { file: path.basename(inventoryPath), sha256: inventorySha256, bytes: inventoryBytes.length },
        fileCount: inventory.fileCount, unpackedBytes: inventory.unpackedBytes,
        storage, ...(runtime ? { runtime: runtime.provenance } : {}),
        qualification, modelTrial: 'not_run_for_this_release', realProjectUse: 'not_run_for_this_release' }));
    }
    const receipt = { schemaVersion: 1, status: archiveResult ? 'frozen' : 'prepared', at: new Date().toISOString(),
      version, revision, platform, sourceTree: tree, timestamp, releaseDirectory,
      inventoryPath, inventorySha256, manifestSha256, deliveryPath: archiveResult ? deliveryPath : null,
      fileCount: inventory.fileCount, unpackedBytes: inventory.unpackedBytes,
      archive: archiveResult ? archive : null, archiveSha256: archiveResult?.archiveSha256 ?? null,
      archiveBytes: archiveResult?.archiveBytes ?? null, archiveWriterSha256: archiveWriter?.sha256 ?? null,
      ...(runtime ? { runtime: runtime.provenance } : {}),
      verification, archiveResult, diskFloorBytes: String(floor), diskFreeBeforeBytes: String(diskBefore), diskFreeAfterBytes: String(diskAfter),
      installed: false, published: false, modelTrial: 'not_run_for_this_release' };
    writeNew(receiptPath, jsonBytes(receipt), 0o600);
    return { ...receipt, receiptPath };
  } catch (error) {
    try { writeNew(failurePath, jsonBytes({ status: 'failed', at: new Date().toISOString(), version, revision, platform,
      code: error.code || 'RELEASE_PREPARE_FAILED', message: error.message, intentPath, releaseDirectory }), 0o600); } catch { /* Preserve original failure. */ }
    throw error;
  }
}

/** Freeze only the committed production dependency closure from an existing qualified npm tree. */
export function prepareRuntimePayload(options = {}) {
  const { revision } = options;
  requireValue(HEX40.test(revision || ''), 'RELEASE_COMMIT_INVALID', 'Choose the exact full source commit for the runtime dependency graph.');
  const source = plainPath(options.sourceRepo, true), gitExecutable = plainPath(options.gitExecutable, false);
  const installed = plainPath(options.installedRoot, true), output = plainPath(options.outputDirectory, true);
  requireValue(!isWithin(source.path, output.path) && !isWithin(output.path, source.path) &&
    !isWithin(installed.path, output.path) && !isWithin(output.path, installed.path) &&
    !physicallyWithin(source, output) && !physicallyWithin(output, source) &&
    !physicallyWithin(installed, output) && !physicallyWithin(output, installed),
    'RELEASE_PATH_OVERLAP', 'The runtime output must be separate from the source checkout and installed dependencies.');
  const git = gitReader(gitExecutable.path, source.path);
  requireValue(git(['rev-parse', '--verify', revision + '^{commit}']).toString('utf8').trim() === revision,
    'RELEASE_COMMIT_INVALID', 'The selected revision must be the exact commit object.');
  const tree = git(['rev-parse', revision + '^{tree}']).toString('utf8').trim();
  const packageBytes = git(['cat-file', 'blob', revision + ':package.json']);
  const packageLockBytes = git(['cat-file', 'blob', revision + ':package-lock.json']);
  let packageJson;
  try { packageJson = JSON.parse(packageBytes); }
  catch { fail('RELEASE_SOURCE_JSON_INVALID', 'Committed package metadata is invalid JSON.'); }
  requireValue(packageJson?.name === 'nomera-shift' && typeof packageJson.version === 'string',
    'RELEASE_SOURCE_JSON_INVALID', 'The selected source must identify the Shift package.');
  checkPathIdentities(source.identities); checkPathIdentities(output.identities);
  const result = freezeRuntimePayload({ packageJson, packageLockBytes, installedRoot: installed.path,
    outputDirectory: output.path, minFreeBytes: options.minFreeBytes });
  checkPathIdentities(source.identities); checkPathIdentities(output.identities);
  return { ...result.receipt, ...result, version: packageJson.version, revision, sourceTree: tree, installed: false, published: false };
}

/** Verify a trusted ZIP and extract into a fresh directory using the shared writer. */
export function extractRelease(options = {}) {
  const { archiveSha256, inventorySha256, archiveWriter, timestamp, expectedVersion,
    expectedRevision, expectedPlatform } = options;
  requireValue(HEX64.test(archiveSha256 || '') && HEX64.test(inventorySha256 || '') &&
    archiveWriter && HEX64.test(archiveWriter.sha256 || ''),
  'RELEASE_EXTRACTION_PINS_REQUIRED', 'Extraction requires the archive, complete inventory and native writer SHA-256 pins.');
  requireValue(typeof options.directory === 'string' && path.isAbsolute(options.directory) &&
    typeof timestamp === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/.test(timestamp),
  'RELEASE_EXTRACTION_INPUT_INVALID', 'Choose a fresh absolute directory and the source UTC timestamp.');
  const archive = plainPath(options.archive, false), inventoryFile = plainPath(options.inventoryPath, false);
  const writer = plainPath(archiveWriter.path, false), directory = path.resolve(options.directory);
  const parent = plainPath(path.dirname(directory), true);
  requireValue(!fs.existsSync(directory), 'RELEASE_OUTPUT_EXISTS', 'Extraction never overlays an existing directory.');
  requireValue(!isWithin(directory, archive.path) && !isWithin(directory, inventoryFile.path) && !isWithin(directory, writer.path),
    'RELEASE_PATH_OVERLAP', 'Extraction cannot contain its own input files.');
  requireValue(fileDigest(archive.path).sha256 === archiveSha256, 'RELEASE_ARCHIVE_PIN_MISMATCH', 'The archive differs from the selected release.');
  requireValue(inventoryFile.stat.size <= 8 * 1024 * 1024 &&
    fileDigest(inventoryFile.path).sha256 === inventorySha256,
  'RELEASE_INVENTORY_PIN_MISMATCH', 'The complete inventory differs from its selected digest.');
  requireValue(fileDigest(writer.path).sha256 === archiveWriter.sha256,
    'RELEASE_WRITER_PIN_MISMATCH', 'The archive writer differs from the selected binary.');
  let inventory;
  const inventoryBytes = fs.readFileSync(inventoryFile.path);
  requireValue(inventoryBytes.length <= 8 * 1024 * 1024 && sha(inventoryBytes) === inventorySha256,
    'RELEASE_INVENTORY_PIN_MISMATCH', 'The inventory bytes changed before parsing.');
  try { inventory = JSON.parse(inventoryBytes); }
  catch { fail('RELEASE_INVENTORY_INVALID', 'The complete inventory is malformed.'); }
  requireValue(inventory.schemaVersion === 1 && inventory.kind === 'complete-predeclared-unpacked-inventory' &&
    inventory.version === expectedVersion && inventory.revision === expectedRevision && inventory.platform === expectedPlatform &&
    HEX40.test(expectedRevision || '') && Number.isSafeInteger(inventory.unpackedBytes) && inventory.unpackedBytes >= 0 &&
    Array.isArray(inventory.files) && inventory.fileCount === inventory.files.length,
  'RELEASE_INVENTORY_INVALID', 'The complete inventory does not identify the selected release.');
  const manifestEntry = inventory.files.find(item => item.path === 'RELEASE.json');
  requireValue(manifestEntry && HEX64.test(manifestEntry.sha256 || '') &&
    (options.expectedManifestSha256 === undefined || options.expectedManifestSha256 === manifestEntry.sha256),
  'RELEASE_MANIFEST_PIN_MISMATCH', 'The release manifest must match the pinned complete inventory.');
  let floor;
  try { floor = BigInt(options.minFreeBytes ?? 0); } catch { fail('RELEASE_DISK_BUDGET_INVALID', 'minFreeBytes must be a nonnegative integer.'); }
  requireValue(floor >= 0n && freeBytes(parent.path) >= floor + BigInt(inventory.unpackedBytes) + 1024n * 1024n,
    'RELEASE_DISK_BUDGET', 'Free space is below the extraction reserve and payload budget.');
  const intent = directory + '-EXTRACT-INTENT.json', receipt = directory + '-EXTRACTED.json';
  const stdoutPath = directory + '-extract.stdout.json', stderrPath = directory + '-extract.stderr.txt';
  for (const file of [intent, receipt, stdoutPath, stderrPath]) {
    requireValue(!fs.existsSync(file), 'RELEASE_OUTPUT_EXISTS', 'This extraction attempt already has retained evidence.');
  }
  writeNew(intent, jsonBytes({ schemaVersion: 1, status: 'started', at: new Date().toISOString(),
    archiveSha256, inventorySha256, manifestSha256: manifestEntry.sha256, directory,
    version: expectedVersion, revision: expectedRevision, platform: expectedPlatform }), 0o600);
  let stdout, stderr, child;
  try {
    stdout = fs.openSync(stdoutPath, 'wx', 0o600); stderr = fs.openSync(stderrPath, 'wx', 0o600);
    child = spawnSync(writer.path, ['--extract', '--root', directory, '--archive', archive.path,
      '--inventory', inventoryFile.path, '--inventory-sha256', inventorySha256, '--timestamp', timestamp],
    { shell: false, windowsHide: true, stdio: ['ignore', stdout, stderr] });
    fs.fsyncSync(stdout); fs.fsyncSync(stderr);
  } finally { if (stdout !== undefined) fs.closeSync(stdout); if (stderr !== undefined) fs.closeSync(stderr); }
  requireValue(!child.error && !child.signal && child.status === 0, 'RELEASE_EXTRACTION_FAILED',
    'Extraction did not finish successfully; retain the partial attempt and inspect its evidence.',
    { stdout: stdoutPath, stderr: stderrPath, exitCode: child.status });
  let result;
  try { result = JSON.parse(fs.readFileSync(stdoutPath, 'utf8')); }
  catch { fail('RELEASE_EXTRACTION_RESULT_INVALID', 'The extractor returned invalid JSON.', { stdout: stdoutPath }); }
  requireValue(result.status === 'verified' && result.mode === 'extract' && result.archiveSha256 === archiveSha256 &&
    result.inventorySha256 === inventorySha256 && result.fileCount === inventory.fileCount,
  'RELEASE_EXTRACTION_RESULT_INVALID', 'The extractor result is not bound to the selected archive and inventory.');
  const verification = verifyPackage({ directory, expectedVersion, expectedRevision, expectedPlatform,
    expectedManifestSha256: manifestEntry.sha256 });
  requireValue(fileDigest(archive.path).sha256 === archiveSha256 &&
    fileDigest(inventoryFile.path).sha256 === inventorySha256 && fileDigest(writer.path).sha256 === archiveWriter.sha256,
  'RELEASE_INPUT_CHANGED', 'An extraction input changed during the operation.');
  checkPathIdentities(parent.identities);
  requireValue(freeBytes(parent.path) >= floor, 'RELEASE_DISK_BUDGET', 'Extraction did not preserve the configured disk reserve.');
  const observed = { schemaVersion: 1, status: 'extracted', at: new Date().toISOString(),
    directory, archiveSha256, inventorySha256, manifestSha256: manifestEntry.sha256,
    version: expectedVersion, revision: expectedRevision, platform: expectedPlatform,
    verification, extraction: result, installed: false };
  writeNew(receipt, jsonBytes(observed), 0o600);
  return { ...observed, receiptPath: receipt };
}
