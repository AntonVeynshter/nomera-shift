import { createHash } from 'node:crypto';

const BUFFER_CHARS = 64 * 1024;
const NO_CHECK = () => {};

/**
 * Hash the exact ordinary JSON.stringify representation of admitted JSON data.
 * The caller has already run import validation and prepareGrowthImport; this
 * function does not replace their Unicode, identity, or preservation checks.
 * Object/receipt order, primitive spelling, escaping, UTF-8, and the existing
 * digest domain stay unchanged. No complete container/document string is made.
 * Individual keys and scalar strings still use the native JSON encoder.
 */
export function digestImportedJson(value, { checkBudget = NO_CHECK } = {}) {
  if (typeof checkBudget !== 'function') throw new TypeError('checkBudget must be a function.');
  checkBudget();
  const hash = createHash('sha256');
  let pieces = [], characters = 0, visits = 0;
  const active = new Set();
  const stack = [{ kind: 'value', value }];

  function flush() {
    if (!pieces.length) return;
    checkBudget();
    hash.update(pieces.join(''), 'utf8');
    pieces = []; characters = 0;
  }
  function emit(token) {
    if (characters + token.length > BUFFER_CHARS) flush();
    if (token.length >= BUFFER_CHARS) {
      checkBudget();
      hash.update(token, 'utf8');
    } else {
      pieces.push(token); characters += token.length;
    }
  }
  function invalid() { throw new TypeError('Import digest requires normalized, acyclic JSON data.'); }

  while (stack.length) {
    if (++visits % 256 === 0) checkBudget();
    const frame = stack[stack.length - 1];
    if (frame.kind === 'value') {
      stack.pop();
      const item = frame.value;
      if (item === null || typeof item === 'string' || typeof item === 'boolean' ||
          (typeof item === 'number' && Number.isFinite(item))) {
        emit(JSON.stringify(item));
        continue;
      }
      if (typeof item !== 'object' || active.has(item)) invalid();
      const array = Array.isArray(item);
      if (!array && ![Object.prototype, null].includes(Object.getPrototypeOf(item))) invalid();
      active.add(item);
      const keys = array ? null : Object.keys(item);
      emit(array ? '[' : '{');
      stack.push({ kind: array ? 'array' : 'object', value: item,
        keys, length: array ? item.length : keys.length, index: 0 });
      continue;
    }
    if (frame.index === frame.length) {
      emit(frame.kind === 'array' ? ']' : '}');
      active.delete(frame.value);
      stack.pop();
      continue;
    }
    const index = frame.index++;
    if (index) emit(',');
    const key = frame.kind === 'array' ? index : frame.keys[index];
    if (frame.kind === 'object') { emit(JSON.stringify(key)); emit(':'); }
    stack.push({ kind: 'value', value: frame.value[key] });
  }
  flush();
  checkBudget();
  return hash.digest('hex');
}
