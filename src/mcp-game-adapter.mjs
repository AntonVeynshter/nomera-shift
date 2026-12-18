// Optional Game-to-MCP boundary. This module registers no tool or transport.
// A trusted launcher supplies one actor and the existing documented Game API.
import { ShiftError } from './errors.mjs';
export const MCP_GAME_TEXT_BYTES = 1792;
export const MCP_GAME_FRAME_BYTES = 2048;
export const MCP_GAME_MEDIA_BYTES = 24 * 1024 * 1024;
export const MCP_GAME_REQUEST_ID_BYTES = 512;
export const GAME_MCP_OPERATIONS = Object.freeze([
  'builds', 'status', 'owner-status', 'owner-claim', 'compare', 'run-report',
  'start', 'attach', 'observe', 'snapshot', 'input', 'focus', 'ping',
  'capture', 'logs', 'memory', 'stop', 'close-abandoned',
]);
export const GAME_MCP_EXECUTION_SCHEMA = Object.freeze({
  type: 'object', properties: {
    operation: { type: 'string', enum: [...GAME_MCP_OPERATIONS] },
    input: { type: 'object' },
  }, required: ['operation', 'input'], additionalProperties: false,
});
export const GAME_MCP_DETAILS_SCHEMA = Object.freeze({
  type: 'object', properties: {
    detail: { type: 'string', pattern: '^details:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' },
    offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
  }, required: ['detail'], additionalProperties: false,
});
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DETAIL = /^details:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OPERATIONS = new Set(GAME_MCP_OPERATIONS);
const AUTHORITY_KEYS = new Set([
  'actor', 'project', 'projectPath', 'projectRoot', 'root', 'module', 'modulePath',
  'config', 'configuration', 'env', 'environment', 'provider', 'policy',
  'sha256', 'operationContext', 'signal',
]);
const MESSAGES = Object.freeze({
  DETAIL_EXPIRED: 'The temporary detail has expired or was evicted.',
  MCP_GAME_INPUT_INVALID: 'Use the closed Game request and provider input schema.',
  MCP_GAME_ACTOR_MISMATCH: 'Use the caller identity fixed by this server launcher.',
  MCP_GAME_REQUEST_ID_INVALID: 'Use a string or integer request ID within the published byte limit.',
  MCP_GAME_EXECUTION_FAILED: 'The Game API did not return a usable result; inspect the same operation.',
  MCP_GAME_OUTPUT_UNAVAILABLE: 'The Game API returned, but its complete output could not be delivered.',
  MCP_GAME_MEDIA_TOO_LARGE: 'Returned media exceeds this adapter limit; it was not delivered or retained.',
  MCP_GAME_DETAILS_UNAVAILABLE: 'The requested immutable detail page could not be delivered.',
  GAME_NATIVE_BUSY: 'The native provider reports a busy operation.',
  LIVE_GAME_SESSION_OWNED: 'The native session is owned by another caller.',
  GAME_PROCESS_CHANGED: 'The native process identity changed.',
  MUTATION_COMPLETION_UNKNOWN: 'The mutation outcome is unknown; inspect the existing operation.',
  GAME_COMMAND_TIMEOUT: 'The existing Game command timed out; inspect its outcome.',
  MAC_OWNER_CHANGED: 'The native owner changed; inspect the existing operation.',
  GAME_ARGUMENTS_INVALID: 'The provider rejected the typed Game input.',
  GAME_ACTOR_MISMATCH: 'The Game input does not match the fixed caller.',
  GAME_PROFILE_CHANGED: 'The selected Game policy changed before dispatch.',
  GAME_PROVIDER_CHANGED: 'The selected provider no longer matches its pinned entry.',
  GAME_OPERATION_NOT_ALLOWED: 'The current project policy does not allow this operation.',
  GAME_RESULT_OUTPUT_FAILED: 'The Game operation returned, but its output could not be saved.',
  GAME_RESULT_INVALID: 'The Game operation returned an invalid result.',
});
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const own = (value, key) => {
  try {
    const d = Object.getOwnPropertyDescriptor(value, key);
    return d && Object.hasOwn(d, 'value') ? d.value : undefined;
  } catch { return undefined; }
};
function record(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
function jsonCopy(value, state = { nodes: 0 }, depth = 0) {
  if (++state.nodes > 4096 || depth > 16) throw new Error('Invalid bounded JSON');
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    if (value.length > 32768) throw new Error('Invalid bounded JSON');
    return value;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const array = Array.isArray(value);
  if (!array && !record(value)) throw new Error('Invalid JSON record');
  const keys = Reflect.ownKeys(value);
  if (array && (Object.getPrototypeOf(value) !== Array.prototype ||
      value.length > 4096 || keys.length !== value.length + 1))
    throw new Error('Invalid JSON array');
  const copy = array ? [] : {};
  for (const key of keys) {
    if (array && key === 'length') continue;
    if (typeof key !== 'string' || ['__proto__', 'prototype', 'constructor'].includes(key))
      throw new Error('Invalid JSON key');
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!d || !Object.hasOwn(d, 'value') || !d.enumerable)
      throw new Error('Invalid JSON member');
    if (array && (!/^(0|[1-9][0-9]*)$/.test(key) ||
        !Number.isSafeInteger(Number(key)) || Number(key) >= value.length))
      throw new Error('Invalid array member');
    copy[key] = jsonCopy(d.value, state, depth + 1);
  }
  return copy;
}
// Share the existing bounded copy without moving semantic actor validation.
// The Game constructor still validates the complete detached value.
export function copyGameMcpActorInput(actor) {
  return jsonCopy(actor);
}
function closed(value, names, required = names) {
  return record(value) && Object.keys(value).every(key => names.includes(key)) &&
    required.every(key => Object.hasOwn(value, key));
}
// The image-export tool shares exactly the ordinary Game input boundary.
export function copyGameMcpExecutionRequest(request, actor) {
  let selected;
  try { selected = jsonCopy(request); }
  catch { throw new ShiftError('MCP_GAME_INPUT_INVALID', MESSAGES.MCP_GAME_INPUT_INVALID); }
  if (!closed(selected, ['operation', 'input']) || !OPERATIONS.has(selected.operation) ||
      !record(selected.input) || bytes(selected) > 32768 ||
      Object.keys(selected.input).some(key => AUTHORITY_KEYS.has(key) &&
        // A status snapshot digest is provider input, not an authority override.
        !(key === 'sha256' && selected.operation === 'status' &&
          typeof selected.input[key] === 'string' && selected.input[key].length === 64 &&
          /^[0-9a-f]{64}$/i.test(selected.input[key]))))
    throw new ShiftError('MCP_GAME_INPUT_INVALID', MESSAGES.MCP_GAME_INPUT_INVALID);
  if (Object.hasOwn(selected.input, 'agentId') &&
      (typeof selected.input.agentId !== 'string' ||
       selected.input.agentId.toLowerCase() !== actor.sessionUuid.toLowerCase()))
    throw new ShiftError('MCP_GAME_ACTOR_MISMATCH', MESSAGES.MCP_GAME_ACTOR_MISMATCH,
      { operation: selected.operation });
  return selected;
}
function textResult(value, isError = false, images = []) {
  const text = JSON.stringify(value);
  if (typeof text !== 'string') throw new Error('Invalid public result');
  return { content: [{ type: 'text', text }, ...images], ...(isError ? { isError: true } : {}) };
}
export function measureGameMcpEnvelope(result, requestId, serverInfo) {
  let mediaBytes = 0;
  const envelope = { ...result, content: result.content.map(block => {
    if (block.type !== 'image') return block;
    mediaBytes += Buffer.byteLength(block.data, 'utf8');
    return { ...block, data: '' };
  }) };
  const modern = { ...envelope, resultType: 'complete',
    _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo } };
  return { neutralBytes: bytes(envelope),
    frameBytes: bytes({ jsonrpc: '2.0', id: requestId, result: modern }), mediaBytes };
}
function validId(id) {
  return (typeof id === 'string' || Number.isSafeInteger(id)) &&
    Buffer.byteLength(JSON.stringify(id), 'utf8') <= MCP_GAME_REQUEST_ID_BYTES;
}
function safeImages(content) {
  if (!Array.isArray(content) || content.length > 4) throw new Error('Invalid media');
  return content.map(block => {
    const type = own(block, 'type'), mimeType = own(block, 'mimeType'), data = own(block, 'data');
    if (type !== 'image' || typeof mimeType !== 'string' ||
        !['image/png', 'image/jpeg', 'image/webp'].includes(mimeType) ||
        typeof data !== 'string' || data.length === 0 || data.length % 4 !== 0 ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw new Error('Invalid media');
    return { type, mimeType, data };
  });
}
export function createGameMcpAdapter({
  actor, serverInfo, runGameCommand, detailWriter, readDetailPage, isGameError,
  mediaBytes = MCP_GAME_MEDIA_BYTES,
} = {}) {
  const copiedActor = jsonCopy(actor), info = jsonCopy(serverInfo);
  if (!closed(copiedActor, ['sessionUuid', 'name']) ||
      typeof copiedActor.sessionUuid !== 'string' || !UUID.test(copiedActor.sessionUuid) ||
      typeof copiedActor.name !== 'string' || !copiedActor.name.trim() ||
      copiedActor.name.length > 200 ||
      !closed(info, ['name', 'version']) ||
      ![info.name, info.version].every(value => typeof value === 'string' &&
        /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(value)) ||
      ![runGameCommand, detailWriter, readDetailPage, isGameError].every(fn => typeof fn === 'function') ||
      !Number.isSafeInteger(mediaBytes) || mediaBytes < 0 || mediaBytes > MCP_GAME_MEDIA_BYTES)
    throw new TypeError('Invalid trusted Game MCP startup configuration');
  const caller = Object.freeze({ ...copiedActor, sessionUuid: copiedActor.sessionUuid.toLowerCase() });
  Object.freeze(info);
  // Do not turn the generic detail reader into access to unrelated task output.
  const issuedDetails = new Map();
  const captureProject = profile => {
    if (!record(profile)) throw new Error('A current loaded project identity is required');
    const identity = Object.fromEntries(['root', 'privateRoot', 'projectId'].map(key => [key, own(profile, key)]));
    const kind = own(profile, 'kind');
    if (kind === 'source-only' || !Object.values(identity).every(value => typeof value === 'string') ||
        (kind !== undefined && typeof kind !== 'string'))
      throw new Error('A current loaded project identity is required');
    if (kind !== undefined) identity.kind = kind;
    return Object.freeze(identity);
  };
  const projectKey = profile => JSON.stringify([profile.root, profile.privateRoot, profile.projectId]);
  const fits = (result, id) => {
    const measured = measureGameMcpEnvelope(result, id, info);
    return measured.neutralBytes <= MCP_GAME_TEXT_BYTES && measured.frameBytes <= MCP_GAME_FRAME_BYTES;
  };
  function refusal(code, details = {}) {
    return textResult({ ok: false, error: {
      code, message: MESSAGES[code], details: { providerCalled: null, retryOperation: false, ...details },
    } }, true);
  }
  function gameError(error, operation) {
    let code = 'MCP_GAME_EXECUTION_FAILED', facts = {};
    let nominal = false;
    try { nominal = isGameError(error) === true; } catch { /* Fixed fallback. */ }
    if (nominal) {
      const c = own(error, 'code'), d = own(error, 'details');
      if (typeof c === 'string' && Object.hasOwn(MESSAGES, c) && !c.startsWith('MCP_')) code = c;
      const called = own(d, 'providerCalled'), received = own(d, 'dispatchResultReceived');
      if (typeof called === 'boolean') facts.providerCalled = called;
      if (typeof received === 'boolean') facts.dispatchResultReceived = received;
      const outcome = own(d, 'operationOutcome');
      if (outcome === 'unknown' || outcome === 'unavailable') facts.operationOutcome = outcome;
      if (own(d, 'phase') === 'post-observation') facts.phase = 'post-observation';
      if (own(d, 'originalCode') === 'GAME_COMMAND_TIMEOUT') facts.originalCode = 'GAME_COMMAND_TIMEOUT';
    }
    return refusal(code, { operation, ...facts });
  }
  function saveValue(profile, value) {
    const key = projectKey(profile);
    const reference = detailWriter(profile)(value);
    if (typeof reference !== 'string' || !DETAIL.test(reference)) throw new Error('Invalid detail reference');
    issuedDetails.set(reference, key);
    return reference;
  }
  async function execute(profile, request, requestId) {
    if (!validId(requestId)) return refusal('MCP_GAME_REQUEST_ID_INVALID', { providerCalled: false });
    let selected, fixedProfile;
    try {
      fixedProfile = captureProject(profile);
      selected = copyGameMcpExecutionRequest(request, caller);
    } catch (error) {
      if (error instanceof ShiftError && error.code === 'MCP_GAME_ACTOR_MISMATCH')
        return refusal(error.code, { operation: error.details.operation, providerCalled: false });
      return refusal('MCP_GAME_INPUT_INVALID', { providerCalled: false });
    }
    const operation = selected.operation;
    let data;
    try {
      // The current project/provider checks remain inside the existing API.
      data = await runGameCommand(fixedProfile, operation, selected.input, { actor: caller });
    } catch (error) { return gameError(error, operation); }
    let value, images, exitCode, reference;
    try {
      value = own(data, 'value'); exitCode = own(data, 'exitCode');
      if (!record(value) || !Number.isSafeInteger(exitCode)) throw new Error('Invalid API result');
      images = safeImages(own(data, 'content') ?? []);
      const result = textResult(value, exitCode !== 0 || value.ok === false, images);
      const measured = measureGameMcpEnvelope(result, requestId, info);
      if (measured.mediaBytes > mediaBytes) {
        reference = saveValue(fixedProfile, value);
        return refusal('MCP_GAME_MEDIA_TOO_LARGE', {
          operation, providerCalled: true, dispatchResultReceived: true,
          operationOutcome: 'unavailable', detail: reference,
          media: { delivered: false, retained: false },
        });
      }
      if (fits(result, requestId)) return result;
      reference = saveValue(fixedProfile, value);
      const brief = textResult({
        ok: exitCode === 0 && value.ok !== false, kind: 'game-mcp-result', operation, exitCode,
        shortened: true, detail: reference, providerCalled: true, retryOperation: false,
        media: { delivered: images.length > 0, retained: false },
      }, exitCode !== 0 || value.ok === false, images);
      if (!fits(brief, requestId)) throw new Error('Complete recovery result exceeds budget');
      return brief;
    } catch {
      return refusal('MCP_GAME_OUTPUT_UNAVAILABLE', {
        operation, providerCalled: true, dispatchResultReceived: true,
        operationOutcome: 'unavailable', ...(reference ? { detail: reference } : {}),
        media: { delivered: false, retained: false },
      });
    }
  }
  async function details(profile, request, requestId) {
    if (!validId(requestId)) return refusal('MCP_GAME_REQUEST_ID_INVALID', { providerCalled: false });
    let selected;
    try {
      selected = jsonCopy(request);
      if (!closed(selected, ['detail', 'offset'], ['detail']) ||
          typeof selected.detail !== 'string' || !DETAIL.test(selected.detail) ||
          (selected.offset !== undefined && (!Number.isSafeInteger(selected.offset) || selected.offset < 0)))
        throw new Error('Invalid detail input');
    } catch { return refusal('MCP_GAME_INPUT_INVALID', { providerCalled: false }); }
    const offset = selected.offset ?? 0;
    try {
      const fixedProfile = captureProject(profile);
      if (issuedDetails.get(selected.detail) !== projectKey(fixedProfile))
        throw new Error('Detail was not issued by this caller-bound adapter for this project');
      const page = await readDetailPage(fixedProfile, selected.detail, { offset });
      if (!page || page.detail !== selected.detail || page.offset !== offset ||
          !Number.isSafeInteger(page.totalBytes) || page.totalBytes < offset ||
          typeof page.chunk !== 'string' || Buffer.from(page.chunk, 'utf8').toString('utf8') !== page.chunk)
        throw new Error('Invalid detail page');
      const available = Buffer.byteLength(page.chunk, 'utf8'), end = offset + available;
      if (end > page.totalBytes || (end < page.totalBytes && available === 0) ||
          page.nextOffset !== (end === page.totalBytes ? null : end)) throw new Error('Invalid continuation');
      const scalars = Array.from(page.chunk);
      const resultFor = length => {
        const chunk = scalars.slice(0, length).join('');
        const next = offset + Buffer.byteLength(chunk, 'utf8');
        return textResult({ ok: true, kind: 'detail-page', detail: selected.detail, offset,
          nextOffset: next === page.totalBytes ? null : next, totalBytes: page.totalBytes, chunk });
      };
      let low = 0, high = scalars.length;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (fits(resultFor(middle), requestId)) low = middle;
        else high = middle - 1;
      }
      const result = resultFor(low);
      if ((low === 0 && offset < page.totalBytes) || !fits(result, requestId))
        throw new Error('Indivisible page exceeds budget');
      return result;
    } catch (error) { return refusal(own(error, 'code') === 'DETAIL_EXPIRED' ? 'DETAIL_EXPIRED' : 'MCP_GAME_DETAILS_UNAVAILABLE', { providerCalled: false }); }
  }
  return Object.freeze({ execute, details });
}
