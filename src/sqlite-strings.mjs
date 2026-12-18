import { fail } from './errors.mjs';

export const SQL_STRING_CODEC_KEY = 'stringCodecVersion';
export const SQL_STRING_CODEC_VERSION = 'utf16-u4.v1';

/** Each original UTF-16 unit has one fixed ASCII representation; NULL stays NULL. */
export function encodeSqlString(value) {
  if (value === null) return null;
  if (typeof value !== 'string') fail('INVALID_INPUT', 'A SQLite identity or searchable value must be a string or null.');
  let encoded = '';
  for (let index = 0; index < value.length; index++) {
    encoded += 'u' + value.charCodeAt(index).toString(16).padStart(4, '0');
  }
  return encoded;
}

/** Decode only the explicitly versioned physical convention; never normalize text. */
export function decodeSqlString(value, { error = fail } = {}) {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length % 5 !== 0) {
    error('NATIVE_STATE_CONFLICT', 'A stored SQLite string has an invalid encoded shape.');
  }
  let decoded = '';
  for (let index = 0; index < value.length; index += 5) {
    if (value.charCodeAt(index) !== 117) {
      error('NATIVE_STATE_CONFLICT', 'A stored SQLite string has an invalid unit marker.');
    }
    let unit = 0;
    for (let digit = 1; digit <= 4; digit++) {
      const code = value.charCodeAt(index + digit);
      const number = code >= 48 && code <= 57 ? code - 48 : code >= 97 && code <= 102 ? code - 87 : -1;
      if (number < 0) error('NATIVE_STATE_CONFLICT', 'A stored SQLite string has an invalid hexadecimal unit.');
      unit = unit * 16 + number;
    }
    decoded += String.fromCharCode(unit);
  }
  return decoded;
}

/** Migration evidence only: reproduce the earlier UTF-8 binding's information loss. */
export function legacySqliteText(value) {
  if (value === null) return null;
  if (typeof value !== 'string') fail('NATIVE_STATE_CONFLICT', 'A historical SQLite identity is not a string.');
  return Buffer.from(value, 'utf8').toString('utf8');
}

/**
 * Canonical text for internal authority/query identities. Preserve the existing
 * 1 MiB bound and canonical key order, while retaining every admitted UTF-16
 * unit. JSON.stringify escapes isolated units without replacing their identity.
 * The iterative traversal also retains bounded historical ledger extensions.
 */
export function canonicalSqliteIdentity(value) {
  const maxBytes = 1024 * 1024, parts = [], active = new Set();
  const stack = [{ kind: 'value', value }];
  let bytes = 0;
  const invalid = () => fail('CANONICAL_JSON_INVALID', 'Use bounded JSON identity data with finite numbers and no cycles.');
  function emit(text) {
    const size = Buffer.byteLength(text, 'utf8');
    if (size > maxBytes - bytes) invalid();
    bytes += size;
    parts.push(text);
  }
  function quote(text) {
    if (text.length + 2 > maxBytes - bytes) invalid();
    emit(JSON.stringify(text));
  }
  while (stack.length) {
    const frame = stack[stack.length - 1];
    if (frame.kind === 'container') {
      if (frame.index === frame.length) {
        emit(frame.array ? ']' : '}');
        active.delete(frame.value);
        stack.pop();
        continue;
      }
      const index = frame.index++;
      if (index) emit(',');
      const key = frame.array ? index : frame.keys[index];
      if (!frame.array) { quote(key); emit(':'); }
      stack.push({ kind: 'value', value: frame.value[key] });
      continue;
    }
    stack.pop();
    const item = frame.value;
    if (typeof item === 'string') quote(item);
    else if (item === null || typeof item === 'boolean') emit(JSON.stringify(item));
    else if (typeof item === 'number') {
      if (!Number.isFinite(item)) invalid();
      emit(JSON.stringify(item));
    } else {
      if (typeof item !== 'object' || active.has(item)) invalid();
      const array = Array.isArray(item);
      if (!array && Object.prototype.toString.call(item) !== '[object Object]') invalid();
      const keys = array ? null : Object.keys(item).sort();
      emit(array ? '[' : '{');
      active.add(item);
      stack.push({ kind: 'container', value: item, array, keys,
        length: array ? item.length : keys.length, index: 0 });
    }
  }
  return parts.join('');
}
