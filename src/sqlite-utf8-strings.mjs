import { fail, ShiftError } from './errors.mjs';
import { canonicalJson } from './canonical-json.mjs';

// New destination files only. The utf16-u4.v1 reader remains in sqlite-strings.mjs.
export const SQL_STRING_CODEC_KEY = 'stringCodecVersion';
export const SQL_STRING_CODEC_VERSION = 'utf8.v1';

function reject(error, code, field, message) {
  throw error(code, field + ': ' + message, { field });
}

function text(value, field, code, error) {
  if (typeof value !== 'string') {
    reject(error, code, field, 'A SQLite text value must be a string.');
  }
  if (!value.isWellFormed()) {
    reject(error, code, field, 'Unpaired UTF-16 surrogates cannot be stored as UTF-8.');
  }
  return value;
}

/**
 * Bind plain text to a new UTF-8 SQLite database. NULL remains NULL.
 * Validate before the native binding can replace an unpaired surrogate.
 * Do not normalize, escape, or interpret codec-looking text.
 */
export function encodeSqlString(value, { field = 'SQLite text', error = fail } = {}) {
  return value === null ? null : text(value, field, 'INVALID_INPUT', error);
}

/**
 * Read text from a database already identified as utf8.v1 by its owner.
 * This is not a legacy decoder or a detector for malformed on-disk UTF-8 bytes.
 */
export function decodeSqlString(value, { field = 'stored SQLite text', error = fail } = {}) {
  return value === null ? null : text(value, field, 'NATIVE_STATE_CONFLICT', error);
}

/**
 * Unicode scalar-value order, matching BINARY on a UTF-8 SQLite database.
 * SQL NULL ordering is separate: callers must order nullable values explicitly.
 */
export function compareSqlStrings(left, right, { field = 'SQLite text', error = fail } = {}) {
  text(left, field + '.left', 'INVALID_INPUT', error);
  text(right, field + '.right', 'INVALID_INPUT', error);
  let leftIndex = 0, rightIndex = 0;
  while (leftIndex < left.length && rightIndex < right.length) {
    const a = left.codePointAt(leftIndex), b = right.codePointAt(rightIndex);
    if (a !== b) return a < b ? -1 : 1;
    leftIndex += a > 0xffff ? 2 : 1;
    rightIndex += b > 0xffff ? 2 : 1;
  }
  return left.length === right.length ? 0 : left.length < right.length ? -1 : 1;
}

/**
 * Retain the existing bounded canonical JSON representation and UTF-16 key order.
 * SQL text ordering must not silently change receipt/query identity spelling.
 * A refusal identifies the caller's field; original legacy digests are never rewritten.
 */
export function canonicalSqliteIdentity(value, { field = 'SQLite identity', error = fail } = {}) {
  try {
    return canonicalJson(value);
  } catch (cause) {
    if (cause instanceof ShiftError && cause.code === 'CANONICAL_JSON_INVALID') {
      reject(error, cause.code, field, cause.message);
    }
    throw cause;
  }
}
