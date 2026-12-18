// Direction G transport protocol. No database or domain authority is carried here.
import { createHash } from 'node:crypto';

export const PROTOCOL = 'shift-g/2';
export const MAX_FRAME_BYTES = 4096;
export const MAX_SCOPE_BYTES = 1024;

// Keep live older dispatchers and their launch records in their own namespace.
// The D queue is deliberately unchanged: SQLite remains the data lock.
export function withProtocolNamespace(input) {
  const result = { ...input };
  const suffix = '.g' + PROTOCOL.split('/')[1];
  for (const key of ['endpoint', 'markerPath']) {
    const value = input[key];
    if (typeof value === 'string' && value.length && !value.endsWith(suffix))
      result[key] = value + suffix;
  }
  if (typeof input.scope === 'string' && input.scope.length) {
    validateScope(input.scope);
    const prefix = PROTOCOL + ':';
    if (!input.scope.startsWith(prefix)) {
      const tagged = prefix + input.scope;
      result.scope = Buffer.byteLength(tagged, 'utf8') <= MAX_SCOPE_BYTES
        ? tagged : prefix + 'sha256:' + createHash('sha256').update(input.scope, 'utf8').digest('hex');
    }
  }
  return result;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CLIENT = new Set(['hello', 'join', 'claim', 'cancel', 'done', 'ping']);
const SERVER = new Set(['welcome', 'offer', 'claim', 'settled', 'pong']);
const OPERATIONS = new Set(['join', 'offer', 'claim', 'cancel', 'done', 'settled', 'ping', 'pong']);
const decoder = new TextDecoder('utf-8', { fatal: true });

export function isUuid(value) {
  return typeof value === 'string' && UUID.test(value);
}

export function validateScope(scope) {
  if (typeof scope !== 'string' || scope.length === 0 ||
      Buffer.byteLength(scope, 'utf8') > MAX_SCOPE_BYTES ||
      (typeof scope.isWellFormed === 'function' && !scope.isWellFormed())) {
    throw new TypeError('G scope must be an exact nonempty UTF-8 string of at most 1024 bytes');
  }
  return scope;
}

export function validateMessage(value, { direction = 'either' } = {}) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      !['either', 'client', 'server'].includes(direction)) {
    throw new TypeError('Invalid G message or direction');
  }
  const allowed = direction === 'client' ? CLIENT : direction === 'server' ? SERVER : new Set([...CLIENT, ...SERVER]);
  if (value.protocol !== PROTOCOL || !allowed.has(value.op) || !isUuid(value.connectionId)) {
    throw new TypeError('Invalid G protocol, operation or connection identity');
  }
  validateScope(value.scope);
  const keys = new Set(['protocol', 'scope', 'op', 'connectionId']);
  if (OPERATIONS.has(value.op)) {
    keys.add('operationId');
    if (!isUuid(value.operationId)) throw new TypeError('Invalid G operation identity');
  }
  if (value.op === 'join') {
    keys.add('remainingMs');
    if (!Number.isInteger(value.remainingMs) || value.remainingMs < 1 || value.remainingMs > 60000)
      throw new TypeError('Invalid G remaining operation budget');
  }
  if (value.op === 'ping' || value.op === 'pong') {
    keys.add('probeId');
    if (!isUuid(value.probeId)) throw new TypeError('Invalid G liveness probe identity');
  }
  if (value.op === 'welcome') {
    keys.add('dispatcherId');
    if (!isUuid(value.dispatcherId)) throw new TypeError('Invalid G dispatcher identity');
  }
  if (value.op === 'settled') {
    keys.add('action');
    if (!['cancel', 'done'].includes(value.action)) throw new TypeError('Invalid G settlement action');
  }
  if (Object.keys(value).some(key => !keys.has(key)) || Object.keys(value).length !== keys.size) {
    throw new TypeError('Unexpected or missing G message fields');
  }
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_FRAME_BYTES) {
    throw new TypeError('G frame exceeds 4096 bytes');
  }
  return Object.freeze({ ...value });
}

export function encodeMessage(value, options) {
  return JSON.stringify(validateMessage(value, options)) + '\n';
}

export function decodeMessage(bytes, options) {
  const data = typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : Buffer.from(bytes);
  if (data.length === 0 || data.length > MAX_FRAME_BYTES) throw new TypeError('Invalid G frame size');
  return validateMessage(JSON.parse(decoder.decode(data)), options);
}

// push consumes complete newline-delimited frames; finish rejects a truncated final frame.
// The pending byte cap is checked independently of the number of complete frames in a chunk.
export function createMessageDecoder(onMessage, { direction = 'either' } = {}) {
  if (typeof onMessage !== 'function') throw new TypeError('G decoder requires a callback');
  let pending = Buffer.alloc(0);
  return {
    push(chunk) {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      let offset = 0;
      while (offset < data.length) {
        const newline = data.indexOf(10, offset);
        const end = newline < 0 ? data.length : newline;
        const piece = data.subarray(offset, end);
        if (pending.length + piece.length > MAX_FRAME_BYTES) throw new TypeError('G frame exceeds 4096 bytes');
        pending = pending.length ? Buffer.concat([pending, piece]) : Buffer.from(piece);
        if (newline < 0) return;
        const frame = pending;
        pending = Buffer.alloc(0);
        onMessage(decodeMessage(frame, { direction }));
        offset = newline + 1;
      }
    },
    finish() {
      if (pending.length) throw new TypeError('Truncated G frame');
    },
  };
}
