import path from 'node:path';
import { createExecutionContext, requireExecutionBudget, isExecutionControlError } from './execution-context.mjs';
import { createHash } from 'node:crypto';
import { ShiftError, fail, requireValue } from './errors.mjs';
import { MAX_OUTPUT_BYTES } from './format.mjs';
import { validateSourceReadProfile } from './source-read.mjs';
import { configuredSourcePath, validateSourceReference } from './source-policy.mjs';
import { scanSourceDirectory, recheckSourceDirectory } from './source-scan.mjs';

const MAX_ENTRIES = 10000;
const MAX_DIRECTORIES = 512;
const MAX_DEPTH = 32;
const MAX_PATH_BYTES = 2 * 1024 * 1024;
const MAX_LITERAL_BYTES = 1024;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
const SHA256 = /^[a-fA-F0-9]{64}$/;
const SNAPSHOT_DOMAIN = 'source-paths-v1:exact-relative-utf8\0';
const pathKey = value => process.platform === 'win32' ? value.toLowerCase() : value;
const comparePaths = (a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
const encodedBytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');

const SCAN_ERRORS = Object.freeze({
  SOURCE_LIST_PROFILE_INVALID: ['SOURCE_PATHS_PROFILE_INVALID', 'Source path lookup requires an explicit valid project.'],
  SOURCE_LIST_INPUT_INVALID: ['SOURCE_PATHS_INPUT_INVALID', 'The source path lookup input is invalid.'],
  SOURCE_LIST_PATH_INVALID: ['SOURCE_PATHS_PATH_INVALID', 'A bounded local source directory is required.'],
  SOURCE_LIST_PATH_DENIED: ['SOURCE_PATHS_PATH_DENIED', 'This private or excluded directory is outside the source view.'],
  SOURCE_LIST_OUTSIDE_ROOTS: ['SOURCE_PATHS_OUTSIDE_ROOTS', 'The directory is outside the configured source roots.'],
  SOURCE_LIST_NOT_DIRECTORY: ['SOURCE_PATHS_NOT_DIRECTORY', 'The selected source path must be a directory.'],
  SOURCE_LIST_NOT_FOUND: ['SOURCE_PATHS_NOT_FOUND', 'The configured source directory was not found.'],
  SOURCE_LIST_SYMLINK_REFUSED: ['SOURCE_PATHS_SYMLINK_REFUSED', 'A symbolic link or junction is outside this source view.'],
  SOURCE_LIST_CHANGED: ['SOURCE_PATHS_CHANGED', 'The source tree, its path or its exclusions changed during inspection.'],
  SOURCE_LIST_IO_ERROR: ['SOURCE_PATHS_IO_ERROR', 'The source tree could not be inspected with the existing filesystem permissions.'],
  SOURCE_LIST_SCAN_LIMIT: ['SOURCE_PATHS_SCAN_LIMIT', 'The source tree exceeds the bounded lookup; no partial result was returned.'],
});

function mapScanError(error) {
  if (isExecutionControlError(error)) throw error;
  if (error instanceof ShiftError) {
    if (error.code.startsWith('SOURCE_PATHS_') ||
      error.code === 'SOURCE_READ_NOT_CONFIGURED' || error.code === 'SOURCE_READ_PROFILE_INVALID') throw error;
    const mapped = Object.hasOwn(SCAN_ERRORS, error.code) ? SCAN_ERRORS[error.code] : undefined;
    if (mapped) fail(...mapped);
  }
  fail('SOURCE_PATHS_IO_ERROR', 'The source tree could not be inspected with the existing filesystem permissions.');
}

function literalBytes(literal) {
  requireValue(typeof literal === 'string' && literal.length > 0 && literal.length <= MAX_LITERAL_BYTES &&
    !literal.includes('\0'), 'SOURCE_PATHS_LITERAL_INVALID',
  'A nonempty Unicode literal without NUL and at most 1024 UTF-8 bytes is required.');
  const bytes = Buffer.from(literal, 'utf8');
  requireValue(bytes.length <= MAX_LITERAL_BYTES && bytes.toString('utf8') === literal,
    'SOURCE_PATHS_LITERAL_INVALID', 'A nonempty well-formed Unicode literal of at most 1024 UTF-8 bytes is required.');
  return bytes;
}

function bounded(condition) {
  requireValue(condition, 'SOURCE_PATHS_SCAN_LIMIT',
    'The source tree exceeds the bounded lookup; no partial result was returned.');
}

function scanPaths(profile, reference, literal, needle, operationContext) {
  try {
    let retainedPathBytes = 0;
    const retainPath = value => {
      retainedPathBytes += Buffer.byteLength(value, 'utf8');
      bounded(retainedPathBytes <= MAX_PATH_BYTES);
      return value;
    };
    const queue = [{ path: retainPath(reference), relative: '', depth: 0 }];
    const directories = [];
    const matches = [];
    let scannedCount = 0;
    let excludedCount = 0;

    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      requireExecutionBudget(operationContext);
      bounded(directories.length < MAX_DIRECTORIES);
      const current = queue[cursor];
      // The scanner resolves current deny aliases independently for each
      // directory. The lower entry budget counts excluded entries as well.
      const data = scanSourceDirectory(profile, current.path, {
        maxEntries: MAX_ENTRIES - scannedCount,
        maxPathBytes: MAX_PATH_BYTES - retainedPathBytes,
      }, { operationContext });
      scannedCount += data.scannedCount;
      retainedPathBytes += data.retainedPathBytes;
      bounded(scannedCount <= MAX_ENTRIES && retainedPathBytes <= MAX_PATH_BYTES);
      excludedCount += data.excludedCount;
      directories.push({ relative: retainPath(current.relative), data });

      for (const entry of data.entries) {
        requireExecutionBudget(operationContext);
        const depth = current.depth + 1;
        // A permitted descendant beyond this depth cannot be silently omitted.
        bounded(depth <= MAX_DEPTH);
        const relative = current.relative ? current.relative + '/' + entry.name : entry.name;
        if (relative.includes(literal)) matches.push({ path: retainPath(relative), type: entry.type });
        if (entry.type === 'directory') {
          bounded(queue.length < MAX_DIRECTORIES);
          queue.push({ path: retainPath(path.join(current.path, entry.name)),
            relative: retainPath(relative), depth });
        }
      }
    }

    // Recheck all previously observed directories and entries after the walk,
    // including current native spellings of configured denied paths. This is
    // observed consistency, not an atomic snapshot against a hostile writer.
    for (const directory of directories) recheckSourceDirectory(directory.data.guard, { operationContext });
    directories.sort((a, b) => comparePaths(a.relative, b.relative));
    matches.sort((a, b) => comparePaths(a.path, b.path));
    const hash = createHash('sha256').update(SNAPSHOT_DOMAIN, 'utf8')
      .update(JSON.stringify({ projectId: profile.projectId, projectRoot: pathKey(path.resolve(profile.root)),
        directory: pathKey(directories[0].data.directory), policy: profile.sourceRead }), 'utf8')
      .update('\0', 'utf8').update(needle).update('\0', 'utf8');
    // Every local snapshot already binds its complete admitted name/type/entry
    // identity inventory, excluded count, directory version and guarded chain.
    for (const directory of directories)
      hash.update(JSON.stringify([directory.relative, directory.data.snapshot]), 'utf8').update('\0', 'utf8');
    return { matches, excludedCount, snapshot: hash.digest('hex') };
  } catch (error) { mapScanError(error); }
}

// Complete bounded metadata lookup below one explicitly selected directory.
// No bodies, regex/globs, symlink following, task helper, store, cache or writes.
export function findSourcePathsPage(profile, options = {}, runtime = {}) {
  const operationContext = createExecutionContext(runtime);
  validateSourceReadProfile(profile, { required: true });
  requireValue(configuredSourcePath(profile?.root) && typeof profile.projectId === 'string' && PROJECT_ID.test(profile.projectId),
    'SOURCE_PATHS_PROFILE_INVALID', 'Source path lookup requires an explicit valid project.');
  requireValue(options && typeof options === 'object' && !Array.isArray(options) &&
    Object.keys(options).every(key => ['path', 'literal', 'offset', 'snapshot', 'limit'].includes(key)),
  'SOURCE_PATHS_INPUT_INVALID', 'Source paths accepts a directory, literal, offset, snapshot and limit.');
  const { path: reference, literal, offset = 0, snapshot: expectedSnapshot, limit = 20 } = options;
  validateSourceReference(reference, 'SOURCE_PATHS');
  const needle = literalBytes(literal);
  requireValue(Number.isSafeInteger(offset) && offset >= 0,
    'SOURCE_PATHS_OFFSET_INVALID', 'The path lookup offset must be a nonnegative safe integer.');
  requireValue(Number.isSafeInteger(limit) && limit >= 1 && limit <= 100,
    'SOURCE_PATHS_LIMIT_INVALID', 'The path lookup limit must be between one and 100.');
  requireValue(expectedSnapshot === undefined || (typeof expectedSnapshot === 'string' && SHA256.test(expectedSnapshot)),
    'SOURCE_PATHS_INPUT_INVALID', 'A path lookup snapshot must be a complete SHA-256 token.');
  requireValue(offset === 0 || expectedSnapshot !== undefined,
    'SOURCE_PATHS_SNAPSHOT_REQUIRED', 'Continue with the snapshot returned by the first path lookup page.');

  const data = scanPaths(profile, reference, literal, needle, operationContext);
  requireValue(expectedSnapshot === undefined || expectedSnapshot.toLowerCase() === data.snapshot,
    'SOURCE_PATHS_SNAPSHOT_MISMATCH', 'The source tree, literal or access policy changed; restart from the first lookup page.');
  requireValue(offset <= data.matches.length, 'SOURCE_PATHS_OFFSET_INVALID',
    'The path lookup offset is outside the matching entries.');
  const result = { ok: true, kind: 'source-paths', projectId: profile.projectId, offset, nextOffset: null,
    totalEntries: data.matches.length, snapshot: data.snapshot, entries: [], excludedCount: data.excludedCount };
  for (let index = offset; index < data.matches.length && result.entries.length < limit; index += 1) {
    const entry = data.matches[index];
    const possible = { ...result, entries: [...result.entries, entry],
      nextOffset: index + 1 < data.matches.length ? index + 1 : null };
    if (encodedBytes(possible) > MAX_OUTPUT_BYTES) break;
    result.entries.push(entry);
  }
  requireValue(offset === data.matches.length || result.entries.length > 0,
    'SOURCE_PATHS_OUTPUT_LIMIT', 'A complete relative path cannot fit the lookup output budget.');
  const next = offset + result.entries.length;
  result.nextOffset = next < data.matches.length ? next : null;
  requireValue(encodedBytes(result) <= MAX_OUTPUT_BYTES,
    'SOURCE_PATHS_OUTPUT_LIMIT', 'The path lookup metadata exceeds its output budget.');
  return result;
}
