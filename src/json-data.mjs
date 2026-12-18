// Shared JSON traversal for cooperating callers. No I/O or retained render graph.
export const DEFAULT_JSON_BYTES = 1024 * 1024;

export class JsonDataRefusal extends TypeError {
  constructor(reason) {
    super('Invalid JSON data.');
    this.name = 'JsonDataRefusal';
    this.reason = reason;
  }
}
const refuse = reason => { throw new JsonDataRefusal(reason); };

function optionsOf(options, allowed) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) refuse('OPTIONS');
  if (Object.keys(options).some(key => !allowed.includes(key))) refuse('OPTIONS');
  return options;
}
function byteLimit(value) {
  if (!Number.isSafeInteger(value) || value < 0) refuse('OPTIONS');
  return value;
}
function countLimit(value) {
  if (value !== Infinity && (!Number.isSafeInteger(value) || value < 1)) refuse('OPTIONS');
  return value;
}

// Copy only when a detached snapshot is requested; encoding walks the caller's
// JSON directly. Both paths share type, cycle, Unicode, depth and size rules.
function traverse(value, { style, maxBytes, maxDepth = Infinity, maxNodes = Infinity, rootKind = 'any' }, copy) {
  const pretty = style === 'pretty';
  const parts = copy ? null : [];
  const active = new Set();
  const stack = [{ kind: 'value', value, depth: 1, parent: null, key: null }];
  let bytes = 0;
  let nodes = 0;
  let snapshot;

  function emit(text) {
    const size = Buffer.byteLength(text, 'utf8');
    if (size > maxBytes - bytes) refuse('BYTES');
    bytes += size;
    if (parts) parts.push(text);
  }
  function quote(text) {
    if (!text.isWellFormed()) refuse('VALUE');
    const remaining = maxBytes - bytes;
    if (text.length + 2 > remaining) refuse('BYTES');
    let size = 2;
    for (const character of text) {
      const point = character.codePointAt(0);
      size += point === 34 || point === 92 ? 2
        : point < 32 ? [8, 9, 10, 12, 13].includes(point) ? 2 : 6
        : point < 128 ? 1 : point < 2048 ? 2 : point < 65536 ? 3 : 4;
      if (size > remaining) refuse('BYTES');
    }
    return JSON.stringify(text);
  }
  function attach(frame, owned) {
    if (!copy) return;
    if (frame.parent === null) snapshot = owned;
    else Object.defineProperty(frame.parent, frame.key, {
      value: owned, enumerable: true, writable: true, configurable: true,
    });
  }

  while (stack.length) {
    const frame = stack[stack.length - 1];
    if (frame.kind === 'container') {
      if (frame.index === frame.length) {
        if (pretty && frame.length) emit('\n' + '  '.repeat(frame.depth - 1));
        emit(frame.array ? ']' : '}');
        if (copy) Object.freeze(frame.output);
        active.delete(frame.value);
        stack.pop();
        continue;
      }
      const index = frame.index++;
      if (index) emit(',');
      if (pretty) emit('\n' + '  '.repeat(frame.depth));
      const key = frame.array ? index : frame.keys[index];
      if (!frame.array) {
        emit(quote(key));
        emit(pretty ? ': ' : ':');
      }
      stack.push({ kind: 'value', value: frame.value[key], depth: frame.depth + 1,
        parent: frame.output, key });
      continue;
    }

    stack.pop();
    if (frame.depth > maxDepth) refuse('DEPTH');
    if (++nodes > maxNodes) refuse('NODES');
    const item = frame.value;
    if (frame.parent === null && frame.depth === 1 && rootKind === 'record' &&
        (item === null || typeof item !== 'object' || Array.isArray(item))) refuse('ROOT_KIND');
    if (item === null || typeof item === 'boolean') {
      emit(JSON.stringify(item));
      attach(frame, item);
    } else if (typeof item === 'number') {
      if (!Number.isFinite(item)) refuse('VALUE');
      emit(JSON.stringify(item));
      attach(frame, item);
    } else if (typeof item === 'string') {
      emit(quote(item));
      attach(frame, item);
    } else {
      if (typeof item !== 'object' || active.has(item)) refuse('VALUE');
      const array = Array.isArray(item);
      if (!array && Object.prototype.toString.call(item) !== '[object Object]') refuse('VALUE');
      const keys = array ? null : Object.keys(item);
      if (style === 'canonical' && keys) keys.sort();
      const length = array ? item.length : keys.length;
      if (length > maxNodes - nodes) refuse('NODES');
      if (length && frame.depth >= maxDepth) refuse('DEPTH');
      const output = copy ? array ? [] : {} : null;
      attach(frame, output);
      emit(array ? '[' : '{');
      active.add(item);
      stack.push({ kind: 'container', value: item, array, keys, length, index: 0,
        depth: frame.depth, output });
    }
  }
  return { text: parts?.join(''), value: snapshot, bytes };
}

/** Encode bounded JSON; canonical sorts UTF-16 keys, pretty uses ordinary order. */
export function encodeJsonData(value, options = {}) {
  const { style = 'canonical', maxBytes = DEFAULT_JSON_BYTES } =
    optionsOf(options, ['style', 'maxBytes']);
  if (style !== 'canonical' && style !== 'pretty') refuse('STYLE');
  return traverse(value, { style, maxBytes: byteLimit(maxBytes) }, false).text;
}

/** Compatibility snapshot: one detached, frozen value and its canonical byte count. */
export function captureJsonData(value, options = {}) {
  const { rootKind = 'any', maxDepth = Infinity, maxNodes = Infinity,
    maxCanonicalBytes = DEFAULT_JSON_BYTES } =
    optionsOf(options, ['rootKind', 'maxDepth', 'maxNodes', 'maxCanonicalBytes']);
  if (rootKind !== 'any' && rootKind !== 'record') refuse('OPTIONS');
  const captured = traverse(value, {
    style: 'compact', rootKind, maxDepth: countLimit(maxDepth), maxNodes: countLimit(maxNodes),
    maxBytes: byteLimit(maxCanonicalBytes),
  }, true);
  return Object.freeze({ value: captured.value, canonicalBytes: captured.bytes });
}

/** Render a snapshot without a second private representation or handle registry. */
export function renderCapturedJson(capture, style, options = {}) {
  if (capture === null || typeof capture !== 'object' || !Object.hasOwn(capture, 'value')) refuse('HANDLE');
  const { maxBytes = DEFAULT_JSON_BYTES } = optionsOf(options, ['maxBytes']);
  return encodeJsonData(capture.value, { style, maxBytes });
}
