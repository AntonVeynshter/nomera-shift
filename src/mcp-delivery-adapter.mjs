// Caller-bound transport for the explicit project delivery capability.
// No provider, store, transport or task is created by importing this module.
import { DELIVERY_INPUT_SCHEMAS, normalizeDeliveryRequest } from './delivery.mjs';
import { measureGameMcpEnvelope } from './mcp-game-adapter.mjs';
import { isExecutionControlError } from './execution-context.mjs';

export const DELIVERY_MCP_TOOLS = Object.freeze({
  shift_release_prepare: 'release-prepare',
  shift_release_status: 'release-status',
  shift_source_check: 'source-check',
});
const DETAIL_RE = /^details:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const JOB_RE = /^rj1_[0-9a-f]{32}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const OPERATIONS = new Set(Object.values(DELIVERY_MCP_TOOLS));
const DETAIL_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    detail: { type: 'string', pattern: '^details:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' },
    offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
  },
  required: ['detail'], additionalProperties: false,
});
export const DELIVERY_MCP_DEFINITIONS = Object.freeze([
  ...Object.entries(DELIVERY_MCP_TOOLS).map(([name, operation]) => Object.freeze({
    name,
    description: operation === 'release-prepare'
      ? 'Prepare one release through the explicitly configured project provider. Retain requestId; inspect the original job after an uncertain response.'
      : operation === 'release-status'
        ? 'Read the original release job through the explicitly configured project provider. This does not start or repeat preparation.'
        : 'Check the recorded source revision through the explicitly configured project provider. This does not compile or start the game.',
    inputSchema: DELIVERY_INPUT_SCHEMAS[operation],
    annotations: { readOnlyHint: operation !== 'release-prepare', destructiveHint: false,
      idempotentHint: operation !== 'release-prepare', openWorldHint: true },
  })),
  Object.freeze({
    name: 'shift_delivery_details',
    description: 'Read a complete immutable output page issued by this caller-bound delivery adapter. This does not invoke a delivery operation.',
    inputSchema: DETAIL_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }),
]);
const MESSAGES = Object.freeze({
  DETAIL_EXPIRED: 'The temporary detail has expired or was evicted.',
  RUN_DEADLINE_INVALID: 'The operation deadline configuration is invalid.',
  RUN_CONTEXT_INVALID: 'The operation context is invalid.',
  RUN_DEADLINE_EXCEEDED: 'The operation budget is exhausted. Inspect the same operation before starting more work.',
  MCP_DELIVERY_INPUT_INVALID: 'Use the closed delivery input schema and original recovery identifiers.',
  MCP_DELIVERY_REQUEST_ID_INVALID: 'Use a string or integer transport request ID within the published byte limit.',
  MCP_DELIVERY_EXECUTION_FAILED: 'The delivery consumer did not return a usable result; inspect the original operation.',
  MCP_DELIVERY_OUTPUT_UNAVAILABLE: 'The delivery consumer returned, but its complete output could not be delivered.',
  MCP_DELIVERY_DETAILS_UNAVAILABLE: 'The requested immutable delivery output page could not be delivered.',
  DELIVERY_INPUT_INVALID: 'Use the closed delivery input schema and original recovery identifiers.',
  DELIVERY_ACTOR_INVALID: 'Use the caller identity fixed at server startup.',
  DELIVERY_PROJECT_INVALID: 'Use the existing ordinary project selected at server startup.',
  DELIVERY_NOT_CONFIGURED: 'This project has no explicit delivery provider declaration.',
  DELIVERY_BINDING_INVALID: 'The current delivery provider declaration is invalid.',
  DELIVERY_OPERATION_NOT_ALLOWED: 'The current project declaration does not allow this delivery operation.',
  DELIVERY_MODULE_UNAVAILABLE: 'The selected delivery entry could not be admitted.',
  DELIVERY_MODULE_CHANGED: 'The selected delivery entry no longer matches its immutable publication.',
  DELIVERY_PROVIDER_INVALID: 'The selected entry does not implement the published delivery API.',
  DELIVERY_PROFILE_CHANGED: 'The current project delivery declaration changed before dispatch.',
  DELIVERY_OPERATION_OUTCOME_UNKNOWN: 'The delivery provider was entered without a usable return; inspect the original operation.',
  DELIVERY_RESULT_INVALID: 'The delivery provider returned an unusable result; inspect the original operation.',
});
const own = (v, k) => {
  try { const d = Object.getOwnPropertyDescriptor(v, k); return d && Object.hasOwn(d, 'value') ? d.value : undefined; }
  catch { return undefined; }
};
function record(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}
function copy(v, state = { nodes: 0 }, depth = 0) {
  if (++state.nodes > 4096 || depth > 16) throw new TypeError('Invalid bounded JSON');
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'string' && v.length <= 32768) return v;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (!record(v)) throw new TypeError('Invalid own-data record');
  const out = {};
  for (const key of Reflect.ownKeys(v)) {
    const d = Object.getOwnPropertyDescriptor(v, key);
    if (typeof key !== 'string' || ['__proto__', 'prototype', 'constructor'].includes(key) ||
        !d || !Object.hasOwn(d, 'value') || !d.enumerable) throw new TypeError('Invalid own-data member');
    out[key] = copy(d.value, state, depth + 1);
  }
  return out;
}
const closed = (v, keys, required = keys) => record(v) &&
  Object.keys(v).every(k => keys.includes(k)) && required.every(k => Object.hasOwn(v, k));
const textResult = (v, isError = false) => ({
  content: [{ type: 'text', text: JSON.stringify(v) }], ...(isError ? { isError: true } : {}),
});
const validId = id => (typeof id === 'string' || Number.isSafeInteger(id)) &&
  Buffer.byteLength(JSON.stringify(id), 'utf8') <= 512;

export function deliveryRecoveryFacts(operation, input) {
  if (operation === 'release-prepare') {
    const value = own(input, 'requestId');
    if (typeof value === 'string' && UUID_RE.test(value)) {
      const requestId = value.toLowerCase();
      return { requestId, jobId: 'rj1_' + requestId.replaceAll('-', '') };
    }
  }
  if (operation === 'release-status') {
    const value = own(input, 'jobId');
    if (typeof value === 'string' && JOB_RE.test(value)) return { jobId: value };
  }
  return {};
}

export function createDeliveryMcpAdapter({
  actor, serverInfo, runDeliveryCommand, detailWriter, readDetailPage, isDeliveryError,
} = {}) {
  const callerCopy = copy(actor), info = copy(serverInfo);
  if (!closed(callerCopy, ['sessionUuid', 'name']) ||
      typeof callerCopy.sessionUuid !== 'string' || !UUID_RE.test(callerCopy.sessionUuid) ||
      typeof callerCopy.name !== 'string' || !callerCopy.name.trim() || callerCopy.name.length > 200 ||
      !closed(info, ['name', 'version']) || ![info.name, info.version].every(v =>
        typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(v)) ||
      ![runDeliveryCommand, detailWriter, readDetailPage, isDeliveryError].every(v => typeof v === 'function'))
    throw new TypeError('Invalid trusted delivery MCP startup configuration');
  const caller = Object.freeze({ ...callerCopy, sessionUuid: callerCopy.sessionUuid.toLowerCase() });
  Object.freeze(info);
  const issued = new Map();
  function identity(profile) {
    if (!record(profile)) throw new TypeError('Missing selected project');
    const value = Object.fromEntries(['root', 'privateRoot', 'projectId'].map(k => [k, own(profile, k)]));
    const kind = own(profile, 'kind');
    if (!Object.values(value).every(v => typeof v === 'string' && v.length > 0) ||
        kind === 'source-only' || (kind !== undefined && kind !== 'task')) throw new TypeError('Invalid selected project');
    if (kind !== undefined) value.kind = kind;
    return Object.freeze(value);
  }
  const projectKey = v => JSON.stringify([v.root, v.privateRoot, v.projectId]);
  function fits(result, id) {
    const b = measureGameMcpEnvelope(result, id, info);
    return b.neutralBytes <= 1792 && b.frameBytes <= 2048 && b.mediaBytes === 0;
  }
  function failure(code, facts = {}) {
    return textResult({ ok: false, error: { code, message: MESSAGES[code],
      details: { providerCalled: null, retryOperation: false, ...facts } } }, true);
  }
  function commandFailure(error, operation, recovery) {
    let code = 'MCP_DELIVERY_EXECUTION_FAILED', facts = {};
    let nominal = false;
    try { nominal = isDeliveryError(error) === true; } catch { /* fixed fallback */ }
    if (nominal) {
      const c = own(error, 'code'), d = own(error, 'details');
      if (typeof c === 'string' && Object.hasOwn(MESSAGES, c) &&
          (c.startsWith('DELIVERY_') || isExecutionControlError(error))) code = c;
      for (const key of ['providerCalled', 'moduleImportEntered', 'dispatchResultReceived']) {
        const value = own(d, key); if (typeof value === 'boolean') facts[key] = value;
      }
      const outcome = own(d, 'operationOutcome'), bindingId = own(d, 'bindingId');
      if (outcome === 'unknown' || outcome === 'unavailable') facts.operationOutcome = outcome;
      if (typeof bindingId === 'string' && SHA_RE.test(bindingId)) facts.bindingId = bindingId;
    }
    return failure(code, { operation, ...facts, ...recovery });
  }
  function save(profile, value) {
    const ref = detailWriter(profile)(value);
    if (typeof ref !== 'string' || !DETAIL_RE.test(ref)) throw new TypeError('Invalid detail reference');
    issued.set(ref, projectKey(profile));
    return ref;
  }
  async function execute(profile, operation, input, requestId) {
    const recovery = deliveryRecoveryFacts(operation, input);
    if (!validId(requestId)) return failure('MCP_DELIVERY_REQUEST_ID_INVALID', { providerCalled: false, ...recovery });
    let selected, fixedProfile;
    try {
      if (!OPERATIONS.has(operation)) throw new TypeError('Unknown delivery operation');
      selected = normalizeDeliveryRequest(operation, input);
      fixedProfile = identity(profile);
    } catch { return failure('MCP_DELIVERY_INPUT_INVALID', { providerCalled: false, ...(OPERATIONS.has(operation) ? { operation } : {}), ...recovery }); }
    let data;
    try { data = await runDeliveryCommand(fixedProfile, selected.operation, selected.input, { actor: caller }); }
    catch (error) { return commandFailure(error, operation, recovery); }
    let ref, returnedBindingId;
    try {
      const resultValue = copy(data);
      if (!closed(resultValue, ['code', 'text', 'bindingId']) ||
          !Number.isSafeInteger(resultValue.code) || typeof resultValue.text !== 'string' ||
          Buffer.byteLength(resultValue.text, 'utf8') > 2048 ||
          typeof resultValue.bindingId !== 'string' || !SHA_RE.test(resultValue.bindingId))
        throw new TypeError('Invalid delivery result');
      returnedBindingId = resultValue.bindingId;
      const value = { kind: 'delivery-mcp-result', operation, input: selected.input, ...recovery,
        result: { code: resultValue.code, text: resultValue.text }, bindingId: resultValue.bindingId, caller,
        providerCalled: true, dispatchResultReceived: true, retryOperation: false };
      const result = textResult(value, resultValue.code !== 0);
      if (fits(result, requestId)) return result;
      ref = save(fixedProfile, value);
      const brief = textResult({ ok: resultValue.code === 0, kind: 'delivery-mcp-result', operation,
        code: resultValue.code, bindingId: resultValue.bindingId, shortened: true, detail: ref,
        providerCalled: true, dispatchResultReceived: true, retryOperation: false, ...recovery }, resultValue.code !== 0);
      if (!fits(brief, requestId)) throw new TypeError('Recovery result exceeds frame budget');
      return brief;
    } catch {
      return failure('MCP_DELIVERY_OUTPUT_UNAVAILABLE', { operation, providerCalled: true,
        dispatchResultReceived: true, operationOutcome: 'unavailable', ...(ref ? { detail: ref } : {}),
        ...(returnedBindingId ? { bindingId: returnedBindingId } : {}), ...recovery });
    }
  }
  async function details(profile, input, requestId) {
    if (!validId(requestId)) return failure('MCP_DELIVERY_REQUEST_ID_INVALID', { providerCalled: false });
    let request;
    try {
      request = copy(input);
      if (!closed(request, ['detail', 'offset'], ['detail']) ||
          typeof request.detail !== 'string' || !DETAIL_RE.test(request.detail) ||
          (request.offset !== undefined && (!Number.isSafeInteger(request.offset) || request.offset < 0)))
        throw new TypeError('Invalid detail input');
    } catch { return failure('MCP_DELIVERY_INPUT_INVALID', { providerCalled: false }); }
    try {
      const fixed = identity(profile), offset = request.offset ?? 0;
      if (issued.get(request.detail) !== projectKey(fixed)) throw new TypeError('Unissued detail');
      const raw = await readDetailPage(fixed, request.detail, { offset });
      const page = copy(raw);
      if (page.detail !== request.detail || page.offset !== offset || !Number.isSafeInteger(page.totalBytes) ||
          page.totalBytes < offset || typeof page.chunk !== 'string' ||
          Buffer.from(page.chunk, 'utf8').toString('utf8') !== page.chunk) throw new TypeError('Invalid page');
      const available = Buffer.byteLength(page.chunk, 'utf8'), end = offset + available;
      if (end > page.totalBytes || (end < page.totalBytes && available === 0) ||
          page.nextOffset !== (end === page.totalBytes ? null : end)) throw new TypeError('Invalid continuation');
      const scalars = Array.from(page.chunk);
      const resultFor = count => {
        const chunk = scalars.slice(0, count).join(''), next = offset + Buffer.byteLength(chunk, 'utf8');
        return textResult({ ok: true, kind: 'detail-page', detail: request.detail, offset,
          nextOffset: next === page.totalBytes ? null : next, totalBytes: page.totalBytes, chunk });
      };
      let lo = 0, hi = scalars.length;
      while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (fits(resultFor(mid), requestId)) lo = mid; else hi = mid - 1; }
      const result = resultFor(lo);
      if ((lo === 0 && offset < page.totalBytes) || !fits(result, requestId)) throw new TypeError('Page exceeds budget');
      return result;
    } catch (error) { return failure(own(error, 'code') === 'DETAIL_EXPIRED' ? 'DETAIL_EXPIRED' : 'MCP_DELIVERY_DETAILS_UNAVAILABLE', { providerCalled: false }); }
  }
  return Object.freeze({ execute, details });
}
