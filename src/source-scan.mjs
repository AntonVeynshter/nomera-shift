import fs from 'node:fs';
import { createExecutionContext, requireExecutionBudget, isExecutionControlError } from './execution-context.mjs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ShiftError, fail, requireValue } from './errors.mjs';
import { checkPathIdentities, isWithin, noSymlinkPath } from './paths.mjs';
import { validateSourceReadProfile } from './source-read.mjs';
import { configuredSourcePath, privateSourceReason, sensitiveSourceRule, validateSourceReference,
  resolveSourceDeniedPaths } from './source-policy.mjs';

const MAX_SCAN_ENTRIES = 10000;
const MAX_SCAN_PATH_BYTES = 2 * 1024 * 1024;
const checkedDirectories = new WeakMap();
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
const POLICY_VERSION = 'source-list-v1';
const pathKey = value => process.platform === 'win32' ? value.toLowerCase() : value;
const samePath = (a, b) => pathKey(a) === pathKey(b);
const canonical = value => Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']'
  : value && typeof value === 'object' ? '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}'
    : JSON.stringify(value);
const equal = (a, b) => canonical(a) === canonical(b);
const sha = value => createHash('sha256').update(value).digest('hex');

function observeSourcePhase(operationContext, invoke) {
  requireExecutionBudget(operationContext);
  const result = invoke();
  requireExecutionBudget(operationContext);
  return result;
}

function closeSourceResource(close, failed, failure) {
  try { close(); }
  catch (error) {
    if (!failed) throw error;
    // Mandatory cleanup remains possible after expiry and cannot replace the primary failure.
    try {
      if (failure instanceof Error) failure.cleanupErrors = [...(failure.cleanupErrors ?? []),
        { phase: 'close', code: error?.code ?? 'IO_ERROR' }];
    } catch { /* Preserve the original failure if its cleanup note cannot be added. */ }
  }
}

function countSelection(options) {
  const { countBefore, countExtensions } = options;
  if (countBefore === undefined) {
    requireValue(countExtensions === undefined, 'SOURCE_LIST_COUNT_BEFORE_REQUIRED',
      'Extension counts require a countBefore timestamp.');
    return null;
  }
  requireValue(typeof countBefore === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(countBefore),
  'SOURCE_LIST_COUNT_BEFORE_INVALID', 'countBefore must be an exact UTC timestamp with seconds and optional three-digit milliseconds.');
  const milliseconds = Date.parse(countBefore);
  const before = countBefore.length === 20 ? countBefore.slice(0, -1) + '.000Z' : countBefore;
  requireValue(Number.isSafeInteger(milliseconds) && new Date(milliseconds).toISOString() === before,
    'SOURCE_LIST_COUNT_BEFORE_INVALID', 'countBefore must name a valid UTC calendar instant.');
  let extensions = null;
  if (countExtensions !== undefined) {
    requireValue(Array.isArray(countExtensions) && countExtensions.length >= 1 && countExtensions.length <= 16 &&
      countExtensions.every(value => typeof value === 'string' && /^\.[a-z0-9]{1,16}$/i.test(value)),
    'SOURCE_LIST_COUNT_EXTENSIONS_INVALID', 'countExtensions must contain one to 16 bounded filename extensions.');
    extensions = countExtensions.map(value => value.toLowerCase());
    requireValue(new Set(extensions).size === extensions.length, 'SOURCE_LIST_COUNT_EXTENSIONS_INVALID',
      'countExtensions must be unique without regard to case.');
    extensions.sort();
  }
  return { before, extensions, extensionSet: extensions === null ? null : new Set(extensions),
    cutoffNs: BigInt(milliseconds) * 1000000n };
}

function stableIdentity(stat) {
  return { dev: String(stat.dev), ino: String(stat.ino), birthtimeNs: String(stat.birthtimeNs) };
}
function directoryVersion(stat) {
  return { ...stableIdentity(stat), mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs) };
}
function entryType(stat) {
  if (stat.isSymbolicLink()) return 'symlink';
  if (stat.isFile()) return 'file';
  if (stat.isDirectory()) return 'directory';
  return 'other';
}
function hintedType(entry) {
  if (entry.isSymbolicLink()) return 'symlink';
  if (entry.isFile()) return 'file';
  if (entry.isDirectory()) return 'directory';
  return null;
}
function denied(candidate, deniedPaths, directory) {
  return Boolean(privateSourceReason(candidate, { directory })) ||
    deniedPaths.some(item => isWithin(item, candidate));
}
function safeName(raw) {
  requireValue(Buffer.isBuffer(raw), 'SOURCE_LIST_IO_ERROR', 'The directory reader did not provide lossless filename bytes.');
  let name;
  try { name = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw); }
  catch { return null; }
  if (!Buffer.from(name, 'utf8').equals(raw) || !name || name === '.' || name === '..' ||
      name.includes('/') || (process.platform === 'win32' && name.includes('\\')) ||
      /[\u0000-\u001f\u007f]/u.test(name)) return null;
  return name;
}
function captureChain(identities, operationContext) {
  return identities.map(identity => {
    const stat = observeSourcePhase(operationContext, () => fs.lstatSync(identity.path, { bigint: true }));
    requireValue(stat.isDirectory() && !stat.isSymbolicLink() &&
      String(stat.dev) === identity.dev && String(stat.ino) === identity.ino,
    'SOURCE_LIST_CHANGED', 'A source directory path changed during inspection.');
    return { path: identity.path, identity: stableIdentity(stat) };
  });
}
function recheckChain(identities, records, operationContext) {
  checkPathIdentities(identities, { operationContext });
  for (const record of records) {
    const stat = observeSourcePhase(operationContext, () => fs.lstatSync(record.path, { bigint: true }));
    requireValue(stat.isDirectory() && !stat.isSymbolicLink() && equal(stableIdentity(stat), record.identity),
      'SOURCE_LIST_CHANGED', 'A source directory path changed during inspection.');
  }
}
function mapListError(error, scanning) {
  if (isExecutionControlError(error)) throw error;
  if (error instanceof ShiftError && error.code.startsWith('SOURCE_LIST_')) throw error;
  if (error?.code === 'SYMLINK_PATH_REFUSED' || error?.code === 'ELOOP')
    fail(scanning ? 'SOURCE_LIST_CHANGED' : 'SOURCE_LIST_SYMLINK_REFUSED',
      'A symbolic link, junction or changed directory is outside this listing.');
  if (error?.code === 'PATH_CHANGED_DURING_READ')
    fail('SOURCE_LIST_CHANGED', 'A source directory path changed during inspection.');
  if (error?.code === 'PATH_OUTSIDE_ROOT')
    fail('SOURCE_LIST_OUTSIDE_ROOTS', 'The directory is outside the configured source roots.');
  if (error?.code === 'ENOENT')
    fail(scanning ? 'SOURCE_LIST_CHANGED' : 'SOURCE_LIST_NOT_FOUND',
      scanning ? 'A directory entry changed during the scan.' : 'The configured source directory was not found.');
  if (error?.code === 'ENOTDIR' || error?.code === 'PATH_NOT_DIRECTORY')
    fail(scanning ? 'SOURCE_LIST_CHANGED' : 'SOURCE_LIST_NOT_DIRECTORY',
      scanning ? 'A directory entry changed during the scan.' : 'The selected path is not a directory.');
  fail('SOURCE_LIST_IO_ERROR', 'The source directory could not be inspected with the existing filesystem permissions.');
}

function checkDirectoryRecord(record, operationContext) {
  const { root, directory, realRoot, realDirectory, identities, chain, before, rootStat, observations } = record;
  for (const observation of observations) {
    const current = observeSourcePhase(operationContext, () => fs.lstatSync(observation.path, { bigint: true }));
    requireValue(entryType(current) === observation.type && equal(stableIdentity(current), observation.identity) &&
      (observation.mtimeNs === undefined || String(current.mtimeNs) === observation.mtimeNs),
      'SOURCE_LIST_CHANGED', 'A directory entry changed during the scan.');
  }
  recheckChain(identities, chain, operationContext);
  const after = observeSourcePhase(operationContext, () => fs.lstatSync(directory, { bigint: true }));
  const rootAfter = observeSourcePhase(operationContext, () => fs.lstatSync(root, { bigint: true }));
  requireValue(after.isDirectory() && !after.isSymbolicLink() &&
    equal(directoryVersion(before), directoryVersion(after)) &&
    rootAfter.isDirectory() && !rootAfter.isSymbolicLink() &&
    equal(stableIdentity(rootStat), stableIdentity(rootAfter)) &&
    samePath(observeSourcePhase(operationContext, () => fs.realpathSync.native(directory)), realDirectory) &&
    samePath(observeSourcePhase(operationContext, () => fs.realpathSync.native(root)), realRoot),
  'SOURCE_LIST_CHANGED', 'The source directory or its path changed during the scan.');
  return { after, rootAfter };
}

function scanDirectory(profile, config, reference, count, budget, operationContext) {
  let retainedPathBytes = 0;
  const retainPath = value => {
    retainedPathBytes += Buffer.byteLength(value, 'utf8');
    requireValue(retainedPathBytes <= budget.maxPathBytes, 'SOURCE_LIST_SCAN_LIMIT',
      'The retained source paths exceed the bounded scan; no partial listing was returned.');
    return value;
  };
  let scanning = false;
  try {
    const projectRoot = retainPath(path.resolve(profile.root));
    const directory = retainPath(path.resolve(projectRoot, reference));
    const deniedPaths = resolveSourceDeniedPaths(projectRoot, config.deniedPaths, { operationContext }).map(retainPath);
    config.deniedPaths.forEach(retainPath);
    requireValue(!denied(directory, deniedPaths, true), 'SOURCE_LIST_PATH_DENIED', 'This private or excluded directory is outside the source view.');
    const roots = config.roots.map(item => retainPath(path.resolve(projectRoot, item))).filter(root => isWithin(root, directory))
      .sort((a, b) => b.length - a.length || Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
    requireValue(roots.length > 0, 'SOURCE_LIST_OUTSIDE_ROOTS', 'The directory is outside the configured source roots.');
    const root = roots[0];
    // Reserve both ancestor-record copies before either checked chain is kept.
    const volumeRoot = path.parse(root).root;
    let ancestor = volumeRoot;
    retainPath(ancestor);
    retainPath(ancestor);
    const relativeAncestors = path.relative(volumeRoot, directory);
    for (const component of relativeAncestors ? relativeAncestors.split(path.sep) : []) {
      ancestor = path.join(ancestor, component);
      retainPath(ancestor);
      retainPath(ancestor);
    }
    const identities = noSymlinkPath(volumeRoot, directory, {}, { operationContext });
    const rootStat = observeSourcePhase(operationContext, () => fs.lstatSync(root, { bigint: true }));
    requireValue(rootStat.isDirectory(), 'SOURCE_LIST_PROFILE_INVALID', 'The configured source root must be a plain directory.');
    const before = observeSourcePhase(operationContext, () => fs.lstatSync(directory, { bigint: true }));
    requireValue(before.isDirectory(), 'SOURCE_LIST_NOT_DIRECTORY', 'The selected source path must be a directory.');
    const chain = captureChain(identities, operationContext);
    const realRoot = retainPath(observeSourcePhase(operationContext, () => fs.realpathSync.native(root)));
    const realDirectory = retainPath(observeSourcePhase(operationContext, () => fs.realpathSync.native(directory)));
    requireValue(isWithin(realRoot, realDirectory), 'SOURCE_LIST_OUTSIDE_ROOTS', 'The directory resolves outside its configured source root.');
    requireValue(!denied(realDirectory, deniedPaths, true), 'SOURCE_LIST_PATH_DENIED', 'This private or excluded directory is outside the source view.');

    const entries = [];
    const observations = [];
    const names = new Set();
    let scannedCount = 0;
    let excludedCount = 0;
    const fileStats = count ? { before: count.before, extensions: count.extensions,
      regularFileCount: 0, matchingExtensionCount: 0, regularBeforeCount: 0,
      coverage: 'all-permitted-entries-in-directory', atomic: false } : null;
    requireExecutionBudget(operationContext);
    const stream = fs.opendirSync(directory, { encoding: 'buffer', bufferSize: 32 });
    scanning = true;
    let failed = false, failure;
    try {
      requireExecutionBudget(operationContext);
      for (;;) {
        const entry = observeSourcePhase(operationContext, () => stream.readSync());
        if (entry === null) break;
        scannedCount += 1;
        requireValue(scannedCount <= Math.min(MAX_SCAN_ENTRIES, budget.maxEntries), 'SOURCE_LIST_SCAN_LIMIT', 'The directory exceeds the bounded source scan; no partial listing was returned.');
        const name = safeName(entry.name);
        if (name === null || sensitiveSourceRule(name)) { excludedCount += 1; continue; }
        const child = path.join(realDirectory, name);
        try { validateSourceReference(child, 'SOURCE_LIST'); }
        catch (error) {
          if (error?.code === 'SOURCE_LIST_PATH_INVALID') { excludedCount += 1; continue; }
          throw error;
        }
        // Private paths need no metadata inspection. A known file's protected
        // filename is also excluded before lstat; an unknown type is inspected
        // so an ordinary directory named credentials remains discoverable.
        const hint = hintedType(entry);
        if (denied(child, deniedPaths, true) ||
            (hint === 'file' && privateSourceReason(child))) { excludedCount += 1; continue; }
        const stat = observeSourcePhase(operationContext, () => fs.lstatSync(child, { bigint: true }));
        const type = entryType(stat);
        requireValue(hint === null || hint === type, 'SOURCE_LIST_CHANGED', 'A directory entry changed type during the scan.');
        const identity = stableIdentity(stat);
        retainPath(child);
        const observation = { path: child, type, identity };
        observations.push(observation);
        if ((type !== 'file' && type !== 'directory') || denied(child, deniedPaths, type === 'directory')) {
          excludedCount += 1;
          continue;
        }
        requireValue(!names.has(name), 'SOURCE_LIST_CHANGED', 'A directory entry was observed more than once during the scan.');
        // Charge both retained entry and name-set references before insertion.
        retainPath(name);
        retainPath(name);
        names.add(name);
        if (count && type === 'file') {
          observation.mtimeNs = String(stat.mtimeNs);
          fileStats.regularFileCount += 1;
          if (count.extensionSet === null || count.extensionSet.has(path.extname(name).toLowerCase())) {
            fileStats.matchingExtensionCount += 1;
            if (stat.mtimeNs < count.cutoffNs) fileStats.regularBeforeCount += 1;
          }
        }
        entries.push({ name, type, identity,
          ...(observation.mtimeNs === undefined ? {} : { mtimeNs: observation.mtimeNs }) });
      }
    } catch (error) { failed = true; failure = error; throw error; }
    finally { closeSourceResource(() => stream.closeSync(), failed, failure); }

    // The default view still binds only names/types/entry identity. Count mode
    // additionally binds mtime for every permitted regular file, including
    // files outside this page or extension selection and files not yet old.
    const record = { projectRoot, root, directory, realRoot, realDirectory, identities, chain,
      before, rootStat, observations, deniedPaths, deniedValues: config.deniedPaths };
    const { after, rootAfter } = checkDirectoryRecord(record, operationContext);
    entries.sort((a, b) => Buffer.compare(Buffer.from(a.name, 'utf8'), Buffer.from(b.name, 'utf8')));
    const snapshot = sha(canonical({ projectId: profile.projectId, projectRoot: pathKey(projectRoot),
      root: { path: pathKey(realRoot), identity: stableIdentity(rootAfter) },
      directory: { path: pathKey(realDirectory), version: directoryVersion(after) },
      ancestors: chain.map(item => ({ path: pathKey(item.path), identity: item.identity })),
      entries, excludedCount, policy: { version: POLICY_VERSION, config: profile.sourceRead },
      ...(count ? { count: { before: count.before, extensions: count.extensions } } : {}) }));
    const guard = Object.freeze({});
    checkedDirectories.set(guard, record);
    return { entries, excludedCount, snapshot, ...(fileStats ? { fileStats } : {}),
      scannedCount, retainedPathBytes, directory: realDirectory, guard };
  } catch (error) { mapListError(error, scanning); }
}

// Internal checked metadata scan shared by list and paths. Callers cannot supply
// a prepared root/policy or bypass admission. Lower budgets only restrict work.
export function scanSourceDirectory(profile, reference, options = {}, runtime = {}) {
  const operationContext = createExecutionContext(runtime);
  const config = validateSourceReadProfile(profile, { required: true });
  requireValue(configuredSourcePath(profile?.root) && typeof profile.projectId === 'string' && PROJECT_ID.test(profile.projectId),
    'SOURCE_LIST_PROFILE_INVALID', 'Source listing requires an explicit valid project.');
  validateSourceReference(reference, 'SOURCE_LIST');
  requireValue(options && typeof options === 'object' && !Array.isArray(options) &&
    Object.keys(options).every(key => ['countBefore', 'countExtensions', 'maxEntries', 'maxPathBytes'].includes(key)),
  'SOURCE_LIST_INPUT_INVALID', 'The internal source scan options are invalid.');
  const maxEntries = options.maxEntries === undefined ? MAX_SCAN_ENTRIES : options.maxEntries;
  const maxPathBytes = options.maxPathBytes === undefined ? MAX_SCAN_PATH_BYTES : options.maxPathBytes;
  requireValue(Number.isSafeInteger(maxEntries) && maxEntries >= 0 && maxEntries <= MAX_SCAN_ENTRIES &&
    Number.isSafeInteger(maxPathBytes) && maxPathBytes >= 0 && maxPathBytes <= MAX_SCAN_PATH_BYTES,
  'SOURCE_LIST_INPUT_INVALID', 'The internal source scan budgets are invalid.');
  return scanDirectory(profile, config, reference, countSelection(options), { maxEntries, maxPathBytes }, operationContext);
}

// The token retains checked metadata privately. A tree caller invokes this after
// its complete walk; list keeps its original local recheck and snapshot contract.
export function recheckSourceDirectory(guard, runtime = {}) {
  const operationContext = createExecutionContext(runtime);
  const record = checkedDirectories.get(guard);
  requireValue(record, 'SOURCE_LIST_INPUT_INVALID', 'A checked source directory is required.');
  try {
    checkDirectoryRecord(record, operationContext);
    requireValue(equal(resolveSourceDeniedPaths(record.projectRoot, record.deniedValues, { operationContext }), record.deniedPaths),
      'SOURCE_LIST_CHANGED', 'The configured source exclusions changed during the scan.');
  } catch (error) { mapListError(error, true); }
}
