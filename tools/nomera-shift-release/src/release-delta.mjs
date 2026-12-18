import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fail, requireValue } from './errors.mjs';
import { checkPathIdentities, isWithin } from './paths.mjs';
import { verifyPackage } from './release-package.mjs';
import {
  plainPath, physicallyWithin, portableSourcePath, validatePortableRecords, writeNew, freeBytes,
} from './release-prepare.mjs';

const HEX64 = /^[a-f0-9]{64}$/, HEX40 = /^[a-f0-9]{40}$/;
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/;
const PLATFORM = /^[a-z0-9]+-[a-z0-9]+$/;
const INVENTORY_LIMIT = 8 * 1024 * 1024, CONTROL_LIMIT = 1024 * 1024;
const RESULT_LIMIT = 64 * 1024, PAYLOAD_LIMIT = 512 * 1024 * 1024;
const ARCHIVE_MARGIN = 32 * 1024 * 1024, METADATA_MARGIN = 1024 * 1024;
const ALGORITHM = 'same-path-sha256-v1';
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const jsonBytes = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const integer = (value, maximum = PAYLOAD_LIMIT) => Number.isSafeInteger(value) && value >= 0 && value <= maximum;
const sameStat = (left, right) => ['dev', 'ino', 'size', 'mode', 'mtimeNs', 'ctimeNs', 'nlink'].every(key => left[key] === right[key]);
const identityKeys = ['version', 'revision', 'platform', 'manifestSha256', 'inventorySha256', 'inventoryBytes', 'fileCount', 'unpackedBytes'];
const planKeys = ['fileCount', 'unpackedBytes', 'reusedFileCount', 'reusedUnpackedBytes', 'removedFileCount'];

function keys(value, allowed, code = 'DELTA_METADATA_INVALID') {
  requireValue(isObject(value) && Object.keys(value).every(key => allowed.includes(key)), code, 'Unexpected metadata shape or fields.');
}
function absolute(value) {
  requireValue(typeof value === 'string' && path.isAbsolute(value) && !/[\u0000-\u001f\u007f]/.test(value),
    'DELTA_PATH_INVALID', 'Delta paths must be explicit absolute local paths.');
  requireValue(!value.split(/[\\/]/).some(part => ['.git', '.nomera-shift'].includes(part.replace(/[. ]+$/, '').toLowerCase())),
    'DELTA_PRIVATE_PATH', 'Delta transport does not enter Git or private project state.');
  if (process.platform === 'win32') requireValue(/^[A-Za-z]:[\\/]/.test(value),
    'DELTA_PATH_INVALID', 'UNC and device namespace paths are not supported.');
  return path.resolve(value);
}
function inputPath(value, directory) {
  const resolved = absolute(value), input = plainPath(resolved, directory);
  const real = fs.realpathSync.native(resolved);
  requireValue(process.platform === 'win32' ? real.toLowerCase() === resolved.toLowerCase() : real === resolved,
    'DELTA_PATH_ALIAS', 'Redirected or short-name input paths are not accepted.');
  return input;
}
function absent(filename) {
  try { fs.lstatSync(filename); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  fail('RELEASE_OUTPUT_EXISTS', 'A delta attempt never overwrites an existing output or retained evidence.');
}
function floorValue(value = 0) {
  requireValue((typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) ||
    (typeof value === 'string' && /^[0-9]{1,128}$/.test(value)) || (typeof value === 'bigint' && value >= 0n),
  'RELEASE_DISK_BUDGET_INVALID', 'minFreeBytes must be a nonnegative integer or bounded decimal integer string.');
  return BigInt(value);
}
function budget(directory, floor, extra = 0) {
  const available = freeBytes(directory);
  requireValue(available >= floor + BigInt(extra), 'RELEASE_DISK_BUDGET',
    'Free space is below the selected reserve and complete operation budget.',
    { freeBytes: String(available), minimumFreeBytes: String(floor + BigInt(extra)) });
  return available;
}

// Bound the reads themselves, hash the exact bytes parsed, and retain every
// named ancestor plus the descriptor identity. No stat-then-readFileSync gap.
function pinnedInput(filename, expectedSha256, { maxBytes, expectedBytes, collect = false } = {}) {
  requireValue(HEX64.test(expectedSha256 || ''), 'DELTA_PIN_REQUIRED', 'Every selected input needs its full SHA-256 pin.');
  const input = inputPath(filename, false);
  function observe() {
    checkPathIdentities(input.identities);
    const fd = fs.openSync(input.path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const before = fs.fstatSync(fd, { bigint: true }), leaf = input.identities.at(-1);
      requireValue(before.isFile() && before.nlink === 1n && (before.mode & 0o7000n) === 0n &&
        String(before.dev) === leaf.dev && String(before.ino) === leaf.ino,
        'DELTA_INPUT_TYPE', 'Delta inputs must be independent regular files with unchanged named identity.');
      requireValue(before.size <= BigInt(maxBytes) && (expectedBytes === undefined || before.size === BigInt(expectedBytes)),
        'DELTA_INPUT_SIZE', 'An input exceeds its limit or selected byte count.');
      const selectedSize = Number(before.size), buffer = Buffer.allocUnsafe(64 * 1024), hash = createHash('sha256');
      const chunks = [];
      let total = 0;
      for (;;) {
        const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, selectedSize - total + 1), null);
        if (!n) break;
        requireValue(total + n <= selectedSize, 'DELTA_INPUT_CHANGED', 'An input grew while being read.');
        hash.update(buffer.subarray(0, n));
        if (collect) chunks.push(Buffer.from(buffer.subarray(0, n)));
        total += n;
      }
      const after = fs.fstatSync(fd, { bigint: true });
      requireValue(sameStat(before, after) && total === selectedSize && hash.digest('hex') === expectedSha256,
        'DELTA_INPUT_CHANGED', 'An input differs from its pinned bytes or changed during reading.');
      checkPathIdentities(input.identities);
      return { stat: after, bytes: total, ...(collect ? { contents: Buffer.concat(chunks, total) } : {}) };
    } finally { fs.closeSync(fd); }
  }
  const first = observe();
  return { ...input, ...first, sha256: expectedSha256, recheck() {
    const next = observe();
    requireValue(sameStat(first.stat, next.stat), 'DELTA_INPUT_CHANGED', 'An input changed after its initial verification.');
  } };
}
function pinnedJson(filename, pin, maximum) {
  const input = pinnedInput(filename, pin, { maxBytes: maximum, collect: true });
  let data;
  try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(input.contents)); }
  catch { fail('DELTA_METADATA_INVALID', 'Pinned metadata is not valid UTF-8 JSON.'); }
  return { ...input, data };
}
function identityValid(value) {
  return typeof value.version === 'string' && value.version.length <= 128 && VERSION.test(value.version) &&
    HEX40.test(value.revision || '') && PLATFORM.test(value.platform || '');
}
function inventory(filename, pin) {
  const input = pinnedJson(filename, pin, INVENTORY_LIMIT), value = input.data;
  keys(value, ['schemaVersion', 'kind', 'version', 'revision', 'platform', 'fileCount', 'unpackedBytes', 'files'], 'DELTA_INVENTORY_INVALID');
  requireValue(value.schemaVersion === 1 && value.kind === 'complete-predeclared-unpacked-inventory' && identityValid(value) &&
    integer(value.fileCount, 100000) && value.fileCount > 0 && Array.isArray(value.files) && value.fileCount === value.files.length &&
    integer(value.unpackedBytes), 'DELTA_INVENTORY_INVALID', 'A complete inventory must identify a bounded full release.');
  const records = new Map();
  let total = 0, previous = '';
  for (const item of value.files) {
    keys(item, ['path', 'bytes', 'sha256', 'mode'], 'DELTA_INVENTORY_INVALID');
    requireValue(typeof item.path === 'string' && item.path.length <= 4096 && item.path.split('/').length <= 128 &&
      item.path > previous && integer(item.bytes) && HEX64.test(item.sha256 || '') &&
      (item.mode === undefined || item.mode === 0 || item.mode === 0o644 || item.mode === 0o755),
    'DELTA_INVENTORY_INVALID', 'Inventory records must be ordered portable files with exact bytes, hashes and supported modes.');
    portableSourcePath(item.path);
    total += item.bytes;
    requireValue(total <= PAYLOAD_LIMIT, 'DELTA_INVENTORY_INVALID', 'The complete payload exceeds its limit.');
    records.set(item.path, { ...item, mode: item.mode || 0o644 });
    previous = item.path;
  }
  validatePortableRecords(value.files, 'DELTA_PATH_COLLISION');
  requireValue(total === value.unpackedBytes && records.has('RELEASE.json'), 'DELTA_INVENTORY_INVALID',
    'The complete inventory must include RELEASE.json and exact full byte totals.');
  const manifest = records.get('RELEASE.json');
  requireValue(manifest.bytes > 0 && manifest.bytes <= INVENTORY_LIMIT, 'DELTA_INVENTORY_INVALID', 'The release manifest must be bounded.');
  return { ...input, records, identity: { version: value.version, revision: value.revision, platform: value.platform,
    manifestSha256: manifest.sha256, inventorySha256: pin, inventoryBytes: input.bytes,
    fileCount: value.fileCount, unpackedBytes: value.unpackedBytes } };
}
function basename(value) {
  requireValue(typeof value === 'string' && value.length <= 255 && !value.includes('/'), 'DELTA_METADATA_INVALID',
    'Portable metadata contains only bounded file basenames.');
  portableSourcePath(value);
  return value;
}
function archiveRecord(value) {
  keys(value, ['file', 'bytes', 'sha256']);
  basename(value.file);
  requireValue(integer(value.bytes, PAYLOAD_LIMIT + ARCHIVE_MARGIN) && value.bytes > 0 && HEX64.test(value.sha256 || ''),
    'DELTA_METADATA_INVALID', 'Archive provenance needs an exact basename, byte count and hash.');
  return { file: value.file, bytes: value.bytes, sha256: value.sha256 };
}
function delivery(filename, pin, target) {
  const input = pinnedJson(filename, pin, CONTROL_LIMIT), value = input.data;
  requireValue(isObject(value) && value.schemaVersion === 1 && value.product === 'NOMERA Shift' && identityValid(value) &&
    ['version', 'revision', 'platform', 'manifestSha256', 'fileCount', 'unpackedBytes'].every(key => value[key] === target.identity[key]) &&
    isObject(value.inventory) && value.inventory.sha256 === target.sha256 && value.inventory.bytes === target.bytes,
  'DELTA_TARGET_DELIVERY_MISMATCH', 'The independently selected DELIVERY does not bind this complete target.');
  basename(value.inventory.file);
  requireValue(typeof value.timestamp === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value.timestamp) &&
    Number.isFinite(Date.parse(value.timestamp)) && new Date(value.timestamp).toISOString() === value.timestamp.replace('Z', '.000Z') &&
    Number(value.timestamp.slice(0, 4)) >= 1980 && Number(value.timestamp.slice(0, 4)) <= 2107,
  'DELTA_TIMESTAMP_INVALID', 'The selected source timestamp must be exact UTC in the supported ZIP range.');
  const archive = archiveRecord(value.archive);
  return { ...input, archive, timestamp: value.timestamp };
}
function derive(base, target) {
  requireValue(base.identity.platform === target.identity.platform, 'DELTA_PLATFORM_MISMATCH', 'Delta base and target platforms must match.');
  const sameManifest = base.identity.manifestSha256 === target.identity.manifestSha256;
  requireValue(!sameManifest || base.sha256 === target.sha256, 'DELTA_IDENTITY_AMBIGUOUS',
    'One immutable manifest identity cannot represent two complete inventories.');
  const carried = [], reused = [];
  for (const [name, item] of target.records) {
    const prior = base.records.get(name);
    (prior && prior.bytes === item.bytes && prior.sha256 === item.sha256 ? reused : carried).push(item);
  }
  const sum = files => files.reduce((total, item) => total + item.bytes, 0);
  return { noOp: sameManifest && base.sha256 === target.sha256, stats: {
    fileCount: carried.length, unpackedBytes: sum(carried), reusedFileCount: reused.length,
    reusedUnpackedBytes: sum(reused), removedFileCount: [...base.records.keys()].filter(name => !target.records.has(name)).length,
  } };
}
function checkIdentity(value, expected, code = 'DELTA_DESCRIPTOR_MISMATCH') {
  requireValue(isObject(value) && identityKeys.every(key => value[key] === expected[key]), code,
    'The selected complete release identity does not match the pinned control metadata.');
}
function verifySelectedPackage(directory, selected) {
  const result = verifyPackage({ directory, expectedVersion: selected.identity.version, expectedRevision: selected.identity.revision,
    expectedPlatform: selected.identity.platform, expectedManifestSha256: selected.identity.manifestSha256 });
  requireValue(jsonBytes(result).length <= RESULT_LIMIT, 'DELTA_VERIFICATION_TOO_LARGE',
    'Package verification metadata exceeds the bounded delta receipt contract.');
  requireValue(result.fileCount === selected.identity.fileCount && result.unpackedBytes === selected.identity.unpackedBytes,
    'DELTA_PACKAGE_MISMATCH', 'Package and complete-inventory totals disagree.');
  const manifest = pinnedJson(path.join(directory, 'RELEASE.json'), selected.identity.manifestSha256, INVENTORY_LIMIT);
  requireValue(manifest.data.inventory.length === selected.records.size - 1 &&
    manifest.data.inventory.every(item => {
      const expected = selected.records.get(item.path);
      return expected && item.path !== 'RELEASE.json' && item.bytes === expected.bytes && item.sha256 === expected.sha256;
    }), 'DELTA_PACKAGE_MISMATCH', 'The manifest payload and external complete inventory disagree.');
  manifest.recheck();
  return result;
}
function writerInput(value) {
  requireValue(isObject(value), 'DELTA_WRITER_PIN_REQUIRED', 'Select an independently pinned native archive writer.');
  return pinnedInput(value.path, value.sha256, { maxBytes: 64 * 1024 * 1024 });
}
function protectedInputs(value = []) {
  requireValue(Array.isArray(value) && value.length <= 128, 'DELTA_PROTECTED_PATHS_INVALID', 'protectedPaths must be a bounded list of existing absolute directories.');
  return value.map(filename => inputPath(filename, true));
}
function separateExistingOutput(output, inputs) {
  for (const input of inputs) requireValue(!isWithin(output.path, input.path) && !isWithin(input.path, output.path) &&
    !physicallyWithin(output, input) && !physicallyWithin(input, output),
  'RELEASE_PATH_OVERLAP', 'The delta output must be separate from inputs and protected directories.');
}
function freshOutput(directory, inputs) {
  directory = absolute(directory);
  const parent = inputPath(path.dirname(directory), true);
  absent(directory);
  for (const input of inputs) requireValue(!isWithin(directory, input.path) && !isWithin(input.path, directory) &&
    !physicallyWithin(input, parent), 'RELEASE_PATH_OVERLAP',
  'Reconstruction must be outside its base, inputs and explicitly protected directories.');
  return { path: directory, parent };
}
function attemptPaths(stem) {
  const result = { intent: stem + '-INTENT.json', receipt: stem + '-RESULT.json',
    stdout: stem + '-native.stdout.json', stderr: stem + '-native.stderr.txt' };
  for (const filename of Object.values(result)) absent(filename);
  return result;
}
function invoke(writer, args, evidence) {
  const child = spawnSync(writer.path, args, { shell: false, windowsHide: true, encoding: null, maxBuffer: RESULT_LIMIT });
  const stdout = child.stdout || Buffer.alloc(0), stderr = child.stderr || Buffer.alloc(0);
  writeNew(evidence.stdout, stdout.subarray(0, RESULT_LIMIT), 0o600);
  writeNew(evidence.stderr, stderr.subarray(0, RESULT_LIMIT), 0o600);
  let failureStage;
  try { const error = JSON.parse(stderr); if (typeof error.stage === 'string' && error.stage.length <= 256) failureStage = error.stage; } catch { /* Optional bounded diagnostic only. */ }
  requireValue(!child.error && !child.signal && child.status === 0 && stdout.length <= RESULT_LIMIT && stderr.length <= RESULT_LIMIT,
    'DELTA_NATIVE_FAILED', 'The native operation did not succeed; retain its partial output and evidence.',
    { stdout: evidence.stdout, stderr: evidence.stderr, exitCode: child.status, cause: child.error?.code || null,
      ...(failureStage ? { stage: failureStage } : {}), stdoutTruncated: stdout.length > RESULT_LIMIT, stderrTruncated: stderr.length > RESULT_LIMIT });
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(stdout)); }
  catch { fail('DELTA_NATIVE_RESULT_INVALID', 'The native writer returned invalid bounded JSON.'); }
}
function checkNative(result, mode, base, target, plan, timestamp) {
  const expectedStatus = mode === 'delta-pack' && plan.noOp ? 'no-op' : 'verified';
  requireValue(isObject(result) && result.status === expectedStatus && result.mode === mode &&
    ['version', 'revision', 'platform', 'fileCount', 'unpackedBytes'].every(key => result[key] === target.identity[key]) &&
    result.inventorySha256 === target.sha256 && result.timestamp === timestamp && isObject(result.delta) &&
    result.slashNames === true && result.duplicateAndTraversalChecks === 'passed' &&
    result.decompressedBytesSha256 === (plan.noOp ? 'not_applicable_no_archive' : 'all_exact'),
  'DELTA_NATIVE_RESULT_INVALID', 'Native result does not identify the selected complete target.');
  const delta = result.delta;
  requireValue(delta.algorithm === ALGORITHM && delta.baseVersion === base.identity.version &&
    delta.baseRevision === base.identity.revision && delta.basePlatform === base.identity.platform &&
    delta.baseInventorySha256 === base.sha256 && delta.baseManifestSha256 === base.identity.manifestSha256 &&
    delta.targetManifestSha256 === target.identity.manifestSha256 && planKeys.every(key => delta[key] === plan.stats[key]) &&
    delta.baseVerification === (mode === 'delta-pack' ? 'inventory-only' : 'complete-tree-exact') &&
    delta.targetVerification === 'complete-tree-exact' &&
    delta.targetModes === (process.platform === 'win32' ? 'portable-declared' : 'posix-exact'),
  'DELTA_NATIVE_RESULT_INVALID', 'Native delta plan or verification scope does not match the selected inputs.');
  if (plan.noOp) requireValue((result.archiveBytes === undefined || result.archiveBytes === 0) &&
    (result.archiveSha256 === undefined || result.archiveSha256 === ''),
  'DELTA_NATIVE_RESULT_INVALID', 'A no-op must not claim an archive.');
  else requireValue(integer(result.archiveBytes, PAYLOAD_LIMIT + ARCHIVE_MARGIN) && result.archiveBytes > 0 &&
    HEX64.test(result.archiveSha256 || ''), 'DELTA_NATIVE_RESULT_INVALID', 'Native result needs its actual delta archive digest.');
}
function writeFinalReceipt(evidence, receipt, directory, floor, descriptor) {
  const bytes = jsonBytes(receipt), metadataBytes = bytes.length + (descriptor?.bytes.length || 0);
  requireValue(metadataBytes <= METADATA_MARGIN, 'DELTA_METADATA_INVALID', 'Final delta metadata exceeds its reserved byte budget.');
  budget(directory, floor, metadataBytes);
  if (descriptor) writeNew(descriptor.path, descriptor.bytes);
  writeNew(evidence.receipt, bytes, 0o600);
}
function nativeArgs(base, target, root, archive, timestamp, baseRoot) {
  return ['--delta', ...(baseRoot ? ['--extract', '--base-root', baseRoot] : []),
    '--root', root, '--archive', archive, '--inventory', target.path, '--inventory-sha256', target.sha256,
    '--base-inventory', base.path, '--base-inventory-sha256', base.sha256, '--timestamp', timestamp];
}
function recheck(inputs, paths) {
  for (const input of inputs) input.recheck();
  for (const input of paths) checkPathIdentities(input.identities);
}
function selectedBase(options) {
  requireValue(isObject(options), 'DELTA_BASE_REQUIRED', 'Select the complete base inventory and its independent expected identity.');
  const base = inventory(options.inventoryPath, options.inventorySha256);
  requireValue(options.expectedVersion === base.identity.version && options.expectedRevision === base.identity.revision &&
    options.expectedPlatform === base.identity.platform && options.expectedManifestSha256 === base.identity.manifestSha256,
  'DELTA_BASE_MISMATCH', 'The base inventory does not match its independently selected identity.');
  return base;
}

/** Prepare a separate transport for a frozen target. Never rebuild or publish the full release. */
export function prepareDeltaRelease(options = {}) {
  const floor = floorValue(options.minFreeBytes), base = selectedBase(options.base);
  requireValue(isObject(options.target), 'DELTA_TARGET_REQUIRED', 'Select a frozen target and independently pinned DELIVERY.');
  const target = inventory(options.target.inventoryPath, options.target.inventorySha256);
  const selected = delivery(options.target.deliveryPath, options.target.deliverySha256, target);
  const plan = derive(base, target), writer = writerInput(options.archiveWriter);
  const tree = inputPath(options.target.directory, true), output = inputPath(options.outputDirectory, true);
  const protectedPaths = protectedInputs(options.protectedPaths);
  separateExistingOutput(output, [tree, base, target, selected, writer, ...protectedPaths]);
  const stem = path.join(output.path, 'nomera-shift-delta-' + base.identity.manifestSha256.slice(0, 12) + '-' + target.identity.manifestSha256.slice(0, 12));
  const archive = stem + '.zip', descriptorPath = stem + '-DELTA.json', evidence = attemptPaths(stem);
  absent(archive); absent(descriptorPath);
  const diskBefore = budget(output.path, floor, plan.noOp ? METADATA_MARGIN : plan.stats.unpackedBytes + ARCHIVE_MARGIN + METADATA_MARGIN);
  const verification = verifySelectedPackage(tree.path, target);
  recheck([base, target, selected, writer], [tree, output, ...protectedPaths]);
  writeNew(evidence.intent, jsonBytes({ schemaVersion: 1, status: 'started', operation: 'prepare-delta', at: new Date().toISOString(),
    base: base.identity, target: target.identity, targetDeliverySha256: selected.sha256, archive, descriptorPath }), 0o600);
  const native = invoke(writer, nativeArgs(base, target, tree.path, archive, selected.timestamp), evidence);
  checkNative(native, 'delta-pack', base, target, plan, selected.timestamp);
  let archiveInput, descriptor, descriptorBytes, status;
  if (plan.noOp) {
    absent(archive); status = 'no-op';
  } else {
    archiveInput = pinnedInput(archive, native.archiveSha256, { maxBytes: PAYLOAD_LIMIT + ARCHIVE_MARGIN, expectedBytes: native.archiveBytes });
    descriptor = { schemaVersion: 1, kind: 'shift-file-delta', algorithm: ALGORITHM,
      base: base.identity, target: { ...target.identity, timestamp: selected.timestamp, deliverySha256: selected.sha256 },
      archive: { file: path.basename(archive), bytes: archiveInput.bytes, sha256: archiveInput.sha256 },
      fallback: { archive: selected.archive }, plan: plan.stats };
    descriptorBytes = jsonBytes(descriptor);
    requireValue(descriptorBytes.length <= RESULT_LIMIT, 'DELTA_METADATA_INVALID', 'The portable delta descriptor exceeds its limit.');
    status = archiveInput.bytes + descriptorBytes.length + base.bytes < selected.archive.bytes ? 'delta-prepared' : 'no-benefit';
  }
  verifySelectedPackage(tree.path, target);
  recheck([base, target, selected, writer, ...(archiveInput ? [archiveInput] : [])], [tree, output, ...protectedPaths]);
  const diskAfter = budget(output.path, floor);
  const receipt = { schemaVersion: 1, status, at: new Date().toISOString(), ...target.identity,
    base: base.identity, timestamp: selected.timestamp, targetDeliverySha256: selected.sha256,
    deltaPath: status === 'delta-prepared' ? descriptorPath : null,
    deltaSha256: status === 'delta-prepared' ? sha(descriptorBytes) : null,
    deltaArchive: archiveInput ? archive : null, deltaArchiveSha256: archiveInput?.sha256 ?? null,
    deltaArchiveBytes: archiveInput?.bytes ?? null, fallback: { archive: selected.archive, proof: 'selected-delivery-only' },
    plan: plan.stats, verification, native, archiveWriterSha256: writer.sha256,
    diskFloorBytes: String(floor), diskFreeBeforeBytes: String(diskBefore), diskFreeAfterBytes: String(diskAfter),
    installed: false, published: false, activated: false };
  writeFinalReceipt(evidence, receipt, output.path, floor,
    status === 'delta-prepared' ? { path: descriptorPath, bytes: descriptorBytes } : undefined);
  return { ...receipt, receiptPath: evidence.receipt };
}

/** Reconstruct a fresh complete package; ordinary stage/activate remain separate owner-controlled steps. */
export function reconstructRelease(options = {}) {
  const floor = floorValue(options.minFreeBytes);
  const control = pinnedJson(options.deltaPath, options.deltaSha256, RESULT_LIMIT), descriptor = control.data;
  keys(descriptor, ['schemaVersion', 'kind', 'algorithm', 'base', 'target', 'archive', 'fallback', 'plan']);
  requireValue(descriptor.schemaVersion === 1 && descriptor.kind === 'shift-file-delta' && descriptor.algorithm === ALGORITHM,
    'DELTA_DESCRIPTOR_INVALID', 'Expected the supported pinned file-delta descriptor.');
  keys(descriptor.base, identityKeys); keys(descriptor.target, [...identityKeys, 'timestamp', 'deliverySha256']);
  const base = inventory(options.baseInventoryPath, descriptor.base.inventorySha256);
  const target = inventory(options.targetInventoryPath, descriptor.target.inventorySha256);
  checkIdentity(descriptor.base, base.identity); checkIdentity(descriptor.target, target.identity);
  const selected = delivery(options.targetDeliveryPath, options.targetDeliverySha256, target);
  requireValue(descriptor.target.deliverySha256 === selected.sha256 && descriptor.target.timestamp === selected.timestamp,
    'DELTA_TARGET_DELIVERY_MISMATCH', 'The delta cannot choose a different target DELIVERY or source timestamp.');
  keys(descriptor.fallback, ['archive']);
  const fallback = archiveRecord(descriptor.fallback.archive);
  requireValue(['file', 'bytes', 'sha256'].every(key => fallback[key] === selected.archive[key]),
    'DELTA_TARGET_DELIVERY_MISMATCH', 'Full fallback provenance must match the independently selected DELIVERY.');
  const plan = derive(base, target);
  requireValue(!plan.noOp, 'DELTA_NOOP_INVALID', 'An identical release does not need a reconstruction archive.');
  keys(descriptor.plan, planKeys);
  requireValue(planKeys.every(key => descriptor.plan[key] === plan.stats[key]), 'DELTA_DESCRIPTOR_MISMATCH',
    'Descriptor counts cannot replace the plan derived from both complete inventories.');
  const archiveSpec = archiveRecord(descriptor.archive);
  requireValue(path.basename(absolute(options.deltaArchive)) === archiveSpec.file, 'DELTA_DESCRIPTOR_MISMATCH', 'Select the declared delta archive basename.');
  const archive = pinnedInput(options.deltaArchive, archiveSpec.sha256, { maxBytes: PAYLOAD_LIMIT + ARCHIVE_MARGIN, expectedBytes: archiveSpec.bytes });
  const writer = writerInput(options.archiveWriter), protectedPaths = protectedInputs(options.protectedPaths);
  let baseTree;
  try { baseTree = inputPath(options.baseDirectory, true); }
  catch (error) { if (error.code === 'ENOENT') fail('DELTA_BASE_UNAVAILABLE', 'The selected complete base directory is absent; use the independently selected full release in a fresh attempt.'); throw error; }
  const output = freshOutput(options.directory, [baseTree, base, target, selected, control, archive, writer, ...protectedPaths]);
  const evidence = attemptPaths(output.path + '-RECONSTRUCT');
  const diskBefore = budget(output.parent.path, floor, target.identity.unpackedBytes + METADATA_MARGIN);
  const baseVerification = verifySelectedPackage(baseTree.path, base);
  recheck([base, target, selected, control, archive, writer], [baseTree, output.parent, ...protectedPaths]);
  writeNew(evidence.intent, jsonBytes({ schemaVersion: 1, status: 'started', operation: 'reconstruct', at: new Date().toISOString(),
    base: base.identity, target: target.identity, targetDeliverySha256: selected.sha256, deltaSha256: control.sha256,
    deltaArchiveSha256: archive.sha256, directory: output.path }), 0o600);
  const native = invoke(writer, nativeArgs(base, target, output.path, archive.path, selected.timestamp, baseTree.path), evidence);
  checkNative(native, 'reconstruct', base, target, plan, selected.timestamp);
  requireValue(native.archiveSha256 === archive.sha256 && native.archiveBytes === archive.bytes,
    'DELTA_NATIVE_RESULT_INVALID', 'The reconstruction result must bind the actual selected delta archive.');
  const verification = verifySelectedPackage(output.path, target);
  verifySelectedPackage(baseTree.path, base);
  recheck([base, target, selected, control, archive, writer], [baseTree, output.parent, ...protectedPaths]);
  const diskAfter = budget(output.parent.path, floor);
  const receipt = { schemaVersion: 1, status: 'reconstructed', at: new Date().toISOString(), ...target.identity,
    base: base.identity, directory: output.path, timestamp: selected.timestamp, targetDeliverySha256: selected.sha256,
    deltaSha256: control.sha256, deltaArchiveSha256: archive.sha256, deltaArchiveBytes: archive.bytes,
    fallback: { archive: selected.archive, proof: 'selected-delivery-only' }, plan: plan.stats,
    baseVerification, verification, native, archiveWriterSha256: writer.sha256,
    diskFloorBytes: String(floor), diskFreeBeforeBytes: String(diskBefore), diskFreeAfterBytes: String(diskAfter),
    installed: false, published: false, activated: false };
  writeFinalReceipt(evidence, receipt, output.parent.path, floor);
  return { ...receipt, receiptPath: evidence.receipt };
}
