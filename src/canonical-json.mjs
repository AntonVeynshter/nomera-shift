import { createHash } from 'node:crypto';
import { fail } from './errors.mjs';
import { DEFAULT_JSON_BYTES, encodeJsonData, JsonDataRefusal } from './json-data.mjs';

const VERSION = 'shift.canonical-json.v1';

function optionsOf(options, allowed, code) {
  if (options === null || typeof options !== 'object' || Array.isArray(options) ||
      Object.keys(options).some(key => !allowed.includes(key))) {
    fail(code, 'Use the documented JSON options.');
  }
  const maxBytes = options.maxBytes === undefined ? DEFAULT_JSON_BYTES : options.maxBytes;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    fail(code, 'Use a nonnegative safe integer JSON byte limit.');
  }
  return { ...options, maxBytes };
}
function versionOf(options, code) {
  const version = options.version === undefined ? VERSION : options.version;
  if (version !== VERSION) fail(code, 'Use the supported canonical JSON version.');
  return version;
}
function encode(value, style, maxBytes) {
  try { return encodeJsonData(value, { style, maxBytes }); }
  catch (error) {
    if (error instanceof JsonDataRefusal) {
      fail('CANONICAL_JSON_INVALID', 'Use bounded JSON data with finite numbers, valid Unicode and no cycles.');
    }
    throw error;
  }
}

/** Deterministic JSON text; no whitespace or trailing LF is added. */
export function canonicalJson(value, options = {}) {
  const selected = optionsOf(options, ['version', 'maxBytes'], 'CANONICAL_JSON_OPTIONS_INVALID');
  versionOf(selected, 'CANONICAL_JSON_OPTIONS_INVALID');
  return encode(value, 'canonical', selected.maxBytes);
}

/** Ordinary property order and two-space indentation, without a trailing LF. */
export function prettyJson(value, options = {}) {
  const selected = optionsOf(options, ['maxBytes'], 'CANONICAL_JSON_OPTIONS_INVALID');
  return encode(value, 'pretty', selected.maxBytes);
}

/** SHA-256 of UTF-8(domain + LF + canonical JSON); historical domains stay separate. */
export function digestJson(value, options = {}) {
  const code = 'DIGEST_JSON_OPTIONS_INVALID';
  const selected = optionsOf(options, ['version', 'domain', 'algorithm', 'maxBytes'], code);
  const version = versionOf(selected, code);
  const { domain, algorithm = 'sha256' } = selected;
  if (typeof domain !== 'string' || domain.length < 1 || domain.length > 128 ||
      /[^\x20-\x7e]/.test(domain) || !domain.trim()) {
    fail(code, 'Use a nonblank printable ASCII domain of one to 128 characters.');
  }
  if (algorithm !== 'sha256') fail(code, 'Use the supported SHA-256 digest algorithm.');
  const canonical = encode(value, 'canonical', selected.maxBytes);
  const sha256 = createHash('sha256').update(domain, 'utf8').update('\n', 'utf8')
    .update(canonical, 'utf8').digest('hex');
  return { version, domain, sha256 };
}
