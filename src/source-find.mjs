import { createHash } from 'node:crypto';
import { createExecutionContext } from './execution-context.mjs';
import { fail, requireValue } from './errors.mjs';
import { MAX_OUTPUT_BYTES } from './format.mjs';
import { readValidatedSourceFile, validateSourceReadProfile } from './source-read.mjs';

const MAX_LITERAL_BYTES = 1024;
const MAX_MATCHES = 100;
const SHA256 = /^[a-fA-F0-9]{64}$/;
const SNAPSHOT_DOMAIN = 'source-find-v1:exact-utf8:overlap\0';
const encodedBytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');

function literalBytes(literal) {
  // A valid UTF-8 encoding cannot be shorter than its UTF-16 code-unit count.
  // Bound allocation before encoding, then reject replacement of lone surrogates.
  requireValue(typeof literal === 'string' && literal.length > 0 && literal.length <= MAX_LITERAL_BYTES,
    'SOURCE_FIND_LITERAL_INVALID', 'A nonempty Unicode literal of at most 1024 UTF-8 bytes is required.');
  const bytes = Buffer.from(literal, 'utf8');
  requireValue(bytes.length <= MAX_LITERAL_BYTES && bytes.toString('utf8') === literal,
    'SOURCE_FIND_LITERAL_INVALID', 'A nonempty well-formed Unicode literal of at most 1024 UTF-8 bytes is required.');
  return bytes;
}

function nextScalar(bytes, start) {
  let next = start + 1;
  while (next < bytes.length && (bytes[next] & 0xc0) === 0x80) next += 1;
  return next;
}

// One permitted file, acquired and fully screened once per call. No reader-page
// reconstruction, cross-file scan, regular expression, cache or filesystem write.
// The native snapshot remains a consistency token, not caller authentication.
export function findSourcePage(profile, options = {}, runtime = {}) {
  const operationContext = createExecutionContext(runtime);
  validateSourceReadProfile(profile, { required: true });
  requireValue(options && typeof options === 'object' && !Array.isArray(options) &&
    Object.keys(options).every(key => ['path', 'literal', 'offset', 'snapshot', 'sha256', 'limit'].includes(key)),
  'SOURCE_FIND_INPUT_INVALID', 'Source find accepts a path, literal, offset, snapshot, optional SHA-256 and limit.');
  const { path: reference, literal, offset = 0, snapshot: expectedSnapshot,
    sha256: expectedSha256, limit = 20 } = options;
  const needle = literalBytes(literal);
  requireValue(Number.isSafeInteger(offset) && offset >= 0,
    'SOURCE_FIND_OFFSET_INVALID', 'The search offset must be a nonnegative safe integer.');
  requireValue(Number.isSafeInteger(limit) && limit >= 1 && limit <= MAX_MATCHES,
    'SOURCE_FIND_LIMIT_INVALID', 'The search limit must be between one and 100.');
  requireValue(expectedSnapshot === undefined || (typeof expectedSnapshot === 'string' && SHA256.test(expectedSnapshot)),
    'SOURCE_FIND_INPUT_INVALID', 'A search snapshot must be a complete SHA-256 token.');
  requireValue(expectedSha256 === undefined || (typeof expectedSha256 === 'string' && SHA256.test(expectedSha256)),
    'SOURCE_FIND_INPUT_INVALID', 'An expected source checksum must be a complete SHA-256.');
  requireValue(offset === 0 || expectedSnapshot !== undefined,
    'SOURCE_FIND_SNAPSHOT_REQUIRED', 'Continue with the snapshot returned by the first search page.');

  // Full-file guards run even for an early hit, an absent literal or an EOF
  // request. No match position or file hash escapes a refused source.
  const source = readValidatedSourceFile(profile, { path: reference, sha256: expectedSha256 }, { operationContext });
  const snapshot = createHash('sha256').update(SNAPSHOT_DOMAIN, 'utf8')
    .update(source.snapshot, 'ascii').update('\0', 'utf8').update(needle).digest('hex');
  requireValue(expectedSnapshot === undefined || expectedSnapshot.toLowerCase() === snapshot,
    'SOURCE_FIND_SNAPSHOT_MISMATCH', 'The source, literal or access policy changed; restart from the first search page.');
  requireValue(offset <= source.bytes.length &&
    (offset === source.bytes.length || (source.bytes[offset] & 0xc0) !== 0x80),
  'SOURCE_FIND_OFFSET_INVALID', 'The search offset must be within the file at a UTF-8 character boundary.');

  const hits = [];
  let position = offset;
  while (hits.length <= limit) {
    const start = source.bytes.indexOf(needle, position);
    if (start === -1) break;
    hits.push({ start, end: start + needle.length });
    // Both operands are valid UTF-8, so literal matches begin/end at scalar
    // boundaries. Advance from the start to preserve overlapping matches.
    position = nextScalar(source.bytes, start);
  }

  // At most limit+1 positions are retained. The first omitted hit supplies an
  // exact continuation, including when JSON budgeting shortens the page.
  for (let count = Math.min(limit, hits.length); count >= 0; count -= 1) {
    if (count === 0 && hits.length > 0) break;
    const result = {
      ok: true, kind: 'source-find', projectId: profile.projectId, offset,
      nextOffset: count < hits.length ? hits[count].start : null,
      totalBytes: source.bytes.length, sha256: source.sha256, snapshot,
      sourceSnapshot: source.snapshot, matches: hits.slice(0, count),
    };
    if (encodedBytes(result) <= MAX_OUTPUT_BYTES) return result;
  }
  fail('SOURCE_FIND_OUTPUT_TOO_LARGE', 'A complete source-search result item cannot fit the output budget.');
}
