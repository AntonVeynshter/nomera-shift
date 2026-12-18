import { requireValue } from './errors.mjs';
import { createExecutionContext } from './execution-context.mjs';
import { MAX_OUTPUT_BYTES } from './format.mjs';
import { validateSourceReadProfile } from './source-read.mjs';
import { configuredSourcePath, validateSourceReference } from './source-policy.mjs';
import { scanSourceDirectory } from './source-scan.mjs';

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
const SHA256 = /^[a-fA-F0-9]{64}$/;
const encodedBytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');

// Bounded, nonrecursive metadata only. No source body, content hash, task helper,
// store, detail spill, cache or mutation. Observed consistency checks are not an
// atomic filesystem snapshot against a privileged concurrent writer.
export function listSourcePage(profile, options = {}, runtime = {}) {
  const operationContext = createExecutionContext(runtime);
  validateSourceReadProfile(profile, { required: true });
  requireValue(configuredSourcePath(profile?.root) && typeof profile.projectId === 'string' && PROJECT_ID.test(profile.projectId),
    'SOURCE_LIST_PROFILE_INVALID', 'Source listing requires an explicit valid project.');
  requireValue(options && typeof options === 'object' && !Array.isArray(options) &&
    Object.keys(options).every(key => ['path', 'offset', 'snapshot', 'limit', 'countBefore', 'countExtensions'].includes(key)),
  'SOURCE_LIST_INPUT_INVALID', 'Source list accepts a path, offset, snapshot, limit and optional age-count parameters.');
  const { path: reference, offset = 0, snapshot: expectedSnapshot, limit = 20 } = options;
  validateSourceReference(reference, 'SOURCE_LIST');
  requireValue(Number.isSafeInteger(offset) && offset >= 0, 'SOURCE_LIST_OFFSET_INVALID', 'The listing offset must be a nonnegative safe integer.');
  requireValue(Number.isSafeInteger(limit) && limit >= 1 && limit <= 100, 'SOURCE_LIST_LIMIT_INVALID', 'The listing limit must be between one and 100.');
  requireValue(expectedSnapshot === undefined || (typeof expectedSnapshot === 'string' && SHA256.test(expectedSnapshot)),
    'SOURCE_LIST_INPUT_INVALID', 'A listing snapshot must be a complete SHA-256 token.');
  requireValue(offset === 0 || expectedSnapshot !== undefined, 'SOURCE_LIST_SNAPSHOT_REQUIRED', 'Continue with the snapshot returned by the first listing page.');
  const data = scanSourceDirectory(profile, reference, {
    countBefore: options.countBefore, countExtensions: options.countExtensions,
  }, { operationContext });
  requireValue(expectedSnapshot === undefined || expectedSnapshot.toLowerCase() === data.snapshot,
    'SOURCE_LIST_SNAPSHOT_MISMATCH', 'The directory listing or its source policy changed; restart from the first page.');
  requireValue(offset <= data.entries.length, 'SOURCE_LIST_OFFSET_INVALID', 'The listing offset is outside the visible entries.');
  const result = { ok: true, kind: 'source-list', projectId: profile.projectId, offset, nextOffset: null,
    totalEntries: data.entries.length, snapshot: data.snapshot, entries: [], excludedCount: data.excludedCount,
    ...(data.fileStats ? { fileStats: data.fileStats } : {}) };
  for (let index = offset; index < data.entries.length && result.entries.length < limit; index += 1) {
    const { name, type } = data.entries[index];
    const possible = { ...result, entries: [...result.entries, { name, type }],
      nextOffset: index + 1 < data.entries.length ? index + 1 : null };
    if (encodedBytes(possible) > MAX_OUTPUT_BYTES) break;
    result.entries.push({ name, type });
  }
  requireValue(offset === data.entries.length || result.entries.length > 0,
    'SOURCE_LIST_OUTPUT_TOO_LARGE', 'A complete directory entry cannot fit the listing output budget.');
  const next = offset + result.entries.length;
  result.nextOffset = next < data.entries.length ? next : null;
  requireValue(encodedBytes(result) <= MAX_OUTPUT_BYTES, 'SOURCE_LIST_OUTPUT_TOO_LARGE', 'The listing metadata exceeds its output budget.');
  return result;
}
