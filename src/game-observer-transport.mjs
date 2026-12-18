import fs from 'node:fs';
import path from 'node:path';
import { ShiftError, requireValue } from './errors.mjs';
import { createExecutionContext, requireExecutionBudget, isExecutionControlError } from './execution-context.mjs';
import { checkPathIdentities, isWithin, noSymlinkPath } from './paths.mjs';

// Adapted from earlier game tooling by AntonVeynshter (MIT).
// Admission and POST now use one private descriptor snapshot. Revalidation
// compares that snapshot rather than reopening different credentials for POST.
// Only the observer protocol is retained; no discovery, PID probe, owner route,
// project-specific exclusions, controller action or automatic retry is included.
const COMMANDS = new Set([
  'observer_status', 'snapshot', 'story_state', 'find', 'material', 'bounds',
  'memory_owners', 'load_phases', 'shader_programs', 'frame_functions',
]);
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const CODE = /^[A-Z][A-Z0-9_]{0,95}$/;
const CREDENTIAL_KEY = /^(?:token|accessToken|refreshToken|authorization|cookie|secret|password|credential|credentials|descriptor|descriptorPath|descriptorFile|imageBase64)$/i;
const IDENTITY_KEYS = ['pid', 'owner', 'label', 'sessionId'];
const MAX_DESCRIPTOR_BYTES = 2048;
const MAX_REQUEST_BYTES = 8192;
const MAX_RESPONSE_BYTES = 2000;
const MESSAGE = 'The observer request could not return a verified result. Inspect current policy and the same session before another request.';
const plain = value => value !== null && typeof value === 'object' &&
  !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const sameState = (left, right) => ['dev', 'ino', 'mode', 'nlink', 'uid', 'size', 'mtimeNs', 'ctimeNs']
  .every(key => left[key] === right[key]);
const samePath = (left, right) => process.platform === 'win32'
  ? left.toLowerCase() === right.toLowerCase() : left === right;
const refuse = code => { throw new ShiftError(code, MESSAGE); };

function localPath(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 32768 &&
    path.isAbsolute(value) && path.resolve(value) === value && !/^[/\\]{2}/.test(value) &&
    !/\p{Cc}/u.test(value) && !value.split(/[/\\]+/).includes('..') &&
    !value.slice(path.parse(value).root.length).includes(':') &&
    Buffer.from(value, 'utf8').toString('utf8') === value;
}

function selected(selection, command) {
  requireValue(COMMANDS.has(command), 'GAME_OBSERVER_COMMAND_UNSUPPORTED', MESSAGE);
  requireValue(plain(selection) && selection.protocol === 'ordinary-v2' &&
    localPath(selection.descriptorFile) && Array.isArray(selection.allowedRoots) &&
    selection.allowedRoots.length >= 1 && selection.allowedRoots.length <= 8 &&
    selection.allowedRoots.every(root => localPath(root) && root !== path.parse(root).root) &&
    Array.isArray(selection.commands) && selection.commands.every(item => COMMANDS.has(item)) &&
    selection.commands.includes(command), 'GAME_OBSERVER_CONFIG_INVALID', MESSAGE);
  const expected = selection.expectedSession;
  requireValue(plain(expected) && Number.isSafeInteger(expected.pid) && expected.pid > 0 &&
    typeof expected.owner === 'string' && UUID.test(expected.owner) &&
    typeof expected.sessionId === 'string' && UUID.test(expected.sessionId) &&
    typeof expected.label === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(expected.label),
  'GAME_OBSERVER_CONFIG_INVALID', MESSAGE);
  const timeoutMs = selection.timeoutMs ?? 1500;
  requireValue(Number.isInteger(timeoutMs) && timeoutMs >= 250 && timeoutMs <= 25000,
    'GAME_OBSERVER_CONFIG_INVALID', MESSAGE);
  return { file: selection.descriptorFile, roots: [...selection.allowedRoots],
    expected: Object.fromEntries(IDENTITY_KEYS.map(key => [key, expected[key]])), timeoutMs };
}

function parsedDescriptor(bytes, expected) {
  let data;
  try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, '')); }
  catch { refuse('GAME_OBSERVER_DESCRIPTOR_INVALID'); }
  requireValue(plain(data) && data.version === 2 && data.role === 'observer' && data.readOnly === true &&
    Number.isSafeInteger(data.pid) && data.pid > 0 && typeof data.owner === 'string' && UUID.test(data.owner) &&
    typeof data.sessionId === 'string' && UUID.test(data.sessionId) &&
    typeof data.label === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(data.label) &&
    Number.isInteger(data.port) && data.port >= 1 && data.port <= 65535 &&
    typeof data.token === 'string' && /^[a-f0-9]{64}$/.test(data.token) &&
    (data.host === undefined || data.host === '127.0.0.1') &&
    (data.endpoint === undefined || data.endpoint === '/observe'),
  'GAME_OBSERVER_DESCRIPTOR_INVALID', MESSAGE);
  requireValue(IDENTITY_KEYS.every(key => data[key] === expected[key]),
    'GAME_OBSERVER_SESSION_MISMATCH', MESSAGE);
  requireValue(typeof data.createdUTC === 'string' && Number.isFinite(Date.parse(data.createdUTC)),
    'GAME_OBSERVER_DESCRIPTOR_INVALID', MESSAGE);
  const expiresAt = data.expiresUTC === undefined ? null :
    typeof data.expiresUTC === 'string' ? Date.parse(data.expiresUTC) : NaN;
  requireValue(expiresAt === null || Number.isFinite(expiresAt),
    'GAME_OBSERVER_DESCRIPTOR_INVALID', MESSAGE);
  return { data, expiresAt, session: { ...expected, createdUTC: new Date(Date.parse(data.createdUTC)).toISOString() } };
}

function pinDescriptor(selection, operationContext) {
  const observe = invoke => {
    requireExecutionBudget(operationContext);
    const value = invoke();
    requireExecutionBudget(operationContext);
    return value;
  };
  const file = selection.file;
  const roots = selection.roots.filter(root => isWithin(root, file))
    .sort((left, right) => right.length - left.length);
  requireValue(roots.length > 0 && !samePath(roots[0], file),
    'GAME_OBSERVER_PATH_DENIED', MESSAGE);
  let identities, real;
  try {
    identities = noSymlinkPath(path.parse(file).root, file, {}, { operationContext });
    real = observe(() => fs.realpathSync.native(file));
    requireValue(samePath(real, file) && isWithin(observe(() => fs.realpathSync.native(roots[0])), real),
      'GAME_OBSERVER_PATH_DENIED', MESSAGE);
  } catch (error) {
    if (isExecutionControlError(error)) throw error;
    if (error instanceof ShiftError) refuse('GAME_OBSERVER_PATH_DENIED');
    refuse('GAME_OBSERVER_DESCRIPTOR_INVALID');
  }
  let fd;
  try {
    requireExecutionBudget(operationContext);
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    requireExecutionBudget(operationContext);
    const read = expectedState => {
      checkPathIdentities(identities, { operationContext });
      const before = observe(() => fs.fstatSync(fd, { bigint: true }));
      const named = observe(() => fs.lstatSync(file, { bigint: true }));
      requireValue(before.isFile() && before.size > 0n && before.size <= BigInt(MAX_DESCRIPTOR_BYTES) &&
        named.isFile() && !named.isSymbolicLink() && sameState(before, named) &&
        (!expectedState || sameState(before, expectedState)),
      expectedState ? 'GAME_OBSERVER_DESCRIPTOR_CHANGED' : 'GAME_OBSERVER_DESCRIPTOR_INVALID', MESSAGE);
      const buffer = Buffer.alloc(Number(before.size) + 1);
      let count = 0;
      while (count < buffer.length) {
        const next = observe(() => fs.readSync(fd, buffer, count, buffer.length - count, count));
        if (!next) break;
        count += next;
      }
      requireValue(count === Number(before.size) &&
        sameState(before, observe(() => fs.fstatSync(fd, { bigint: true }))) &&
        sameState(before, observe(() => fs.lstatSync(file, { bigint: true }))) &&
        samePath(observe(() => fs.realpathSync.native(file)), real),
      'GAME_OBSERVER_DESCRIPTOR_CHANGED', MESSAGE);
      checkPathIdentities(identities, { operationContext });
      return { bytes: buffer.subarray(0, count), state: before };
    };
    const original = read();
    const parsed = parsedDescriptor(original.bytes, selection.expected);
    const secrets = [parsed.data.token, file, real];
    // Recorded identity must remain exact; never publish an identity containing
    // the private capability or descriptor path under an innocent field name.
    requireValue(Object.values(parsed.session).every(value => typeof value !== 'string' ||
      !secrets.some(secret => value.includes(secret))),
    'GAME_OBSERVER_DESCRIPTOR_INVALID', MESSAGE);
    const check = () => {
      try {
        requireValue(read(original.state).bytes.equals(original.bytes),
          'GAME_OBSERVER_DESCRIPTOR_CHANGED', MESSAGE);
      } catch (error) {
        if (isExecutionControlError(error)) throw error;
        refuse('GAME_OBSERVER_DESCRIPTOR_CHANGED');
      }
      requireValue(parsed.expiresAt === null || parsed.expiresAt > Date.now(),
        'GAME_OBSERVER_DESCRIPTOR_EXPIRED', MESSAGE);
    };
    check();
    return { data: parsed.data, session: parsed.session, secrets, check,
      close: () => { const opened = fd; fd = undefined; fs.closeSync(opened); } };
  } catch (error) {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* Preserve the original admission refusal. */ }
    if (error instanceof ShiftError) throw error;
    refuse('GAME_OBSERVER_DESCRIPTOR_INVALID');
  }
}

function sanitizeResult(value, secrets) {
  let redacted = false;
  const text = input => {
    let output = input;
    for (const secret of secrets) output = output.split(secret).join('[redacted]');
    output = output.replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
      .replace(/\bsk-[A-Za-z0-9_-]{12,}/g, '[redacted]');
    if (output !== input) redacted = true;
    return output;
  };
  const walk = (item, depth) => {
    requireValue(depth <= 12, 'GAME_OBSERVER_RESPONSE_INVALID', MESSAGE);
    if (typeof item === 'string') return text(item);
    if (Array.isArray(item)) return item.map(child => walk(child, depth + 1));
    if (plain(item)) {
      const pairs = [], keys = new Set();
      for (const [key, child] of Object.entries(item)) {
        if (CREDENTIAL_KEY.test(key)) { redacted = true; continue; }
        const safeKey = text(key);
        requireValue(!keys.has(safeKey), 'GAME_OBSERVER_RESPONSE_INVALID', MESSAGE);
        keys.add(safeKey);
        pairs.push([safeKey, walk(child, depth + 1)]);
      }
      return Object.fromEntries(pairs);
    }
    requireValue(item === null || typeof item === 'boolean' || (typeof item === 'number' && Number.isFinite(item)),
      'GAME_OBSERVER_RESPONSE_INVALID', MESSAGE);
    return item;
  };
  const result = walk(value, 0);
  return { result, resultRedacted: redacted };
}

function replyIdentity(data, command, expected) {
  const required = command === 'observer_status';
  for (const [key, value] of Object.entries({ role: 'observer', readOnly: true, ...expected })) {
    requireValue((!required && !Object.hasOwn(data, key)) || data[key] === value,
      'GAME_OBSERVER_IDENTITY_MISMATCH', MESSAGE);
  }
}

/**
 * selection and command arguments come from the current-profile wrapper.
 * checkPolicy is its synchronous in-process guard, never a public CLI option.
 * Response flags describe this HTTP exchange, not native control or game effects.
 */
export async function queryOrdinaryObserver(selection, command, args, options = {}) {
  let requestAttempted = false, responseReceived = false, responseBodyReceived = false;
  let phase = 'preflight', snapshot, signal, outcome, failure, failed = false;
  let deadlineLimited = false;
  try {
    requireValue(plain(options) && Reflect.ownKeys(options).every(key => key === 'checkPolicy' || key === 'operationContext') &&
      typeof options.checkPolicy === 'function', 'GAME_OBSERVER_CONFIG_INVALID', MESSAGE);
    const operationContext = createExecutionContext({ operationContext: options.operationContext });
    const checkPolicy = () => {
      requireExecutionBudget(operationContext);
      const checked = options.checkPolicy();
      requireExecutionBudget(operationContext);
      requireValue(!checked || typeof checked.then !== 'function', 'GAME_OBSERVER_CONFIG_INVALID', MESSAGE);
      requireValue(checked !== false, 'GAME_PROFILE_CHANGED', MESSAGE);
    };
    checkPolicy();
    const chosen = selected(selection, command);
    requireValue(plain(args), 'GAME_OBSERVER_CONFIG_INVALID', MESSAGE);
    snapshot = pinDescriptor(chosen, operationContext);
    let body;
    try { body = JSON.stringify({ command, args, expectedSession: chosen.expected }); }
    catch { refuse('GAME_OBSERVER_REQUEST_LIMIT'); }
    requireValue(Buffer.byteLength(body) <= MAX_REQUEST_BYTES, 'GAME_OBSERVER_REQUEST_LIMIT', MESSAGE);
    const guard = () => { checkPolicy(); snapshot.check(); };
    guard();
    const remaining = requireExecutionBudget(operationContext);
    deadlineLimited = remaining <= chosen.timeoutMs;
    signal = AbortSignal.timeout(Math.min(chosen.timeoutMs, remaining));
    const requestedAt = new Date().toISOString();
    requireExecutionBudget(operationContext);
    phase = 'request';
    requestAttempted = true;
    const response = await fetch('http://127.0.0.1:' + snapshot.data.port + '/observe', {
      method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + snapshot.data.token },
      body, signal,
    });
    responseReceived = true;
    requireValue(response && typeof response.ok === 'boolean' && response.body &&
      typeof response.body.getReader === 'function', 'GAME_OBSERVER_RESPONSE_INVALID', MESSAGE);
    const reader = response.body.getReader(), chunks = [];
    let total = 0, bodyFailure, bodyFailed = false;
    try {
      for (;;) {
        requireExecutionBudget(operationContext);
        const { done, value } = await reader.read();
        if (done) { responseBodyReceived = true; break; }
        requireExecutionBudget(operationContext);
        requireValue(value instanceof Uint8Array, 'GAME_OBSERVER_RESPONSE_INVALID', MESSAGE);
        total += value.byteLength;
        if (total > MAX_RESPONSE_BYTES) refuse('GAME_OBSERVER_RESPONSE_LIMIT');
        chunks.push(value);
      }
    } catch (error) { bodyFailure = error; bodyFailed = true; }
    finally {
      if (!responseBodyReceived) try { await reader.cancel(); } catch (error) {
        if (!bodyFailed) { bodyFailure = error; bodyFailed = true; }
      }
      try { reader.releaseLock(); } catch (error) {
        if (!bodyFailed) { bodyFailure = error; bodyFailed = true; }
      }
    }
    if (bodyFailed) throw bodyFailure;
    const respondedAt = new Date().toISOString();
    phase = 'post-observation';
    guard();
    let data;
    try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
    catch { refuse('GAME_OBSERVER_RESPONSE_INVALID'); }
    requireValue(plain(data) && typeof data.ok === 'boolean', 'GAME_OBSERVER_RESPONSE_INVALID', MESSAGE);
    if (!response.ok || !data.ok) {
      const code = typeof data.code === 'string' && CODE.test(data.code) &&
        !snapshot.secrets.some(secret => data.code.includes(secret)) ? data.code : 'GAME_OBSERVER_REQUEST_FAILED';
      refuse(code);
    }
    replyIdentity(data, command, chosen.expected);
    const sanitized = sanitizeResult(data, snapshot.secrets);
    guard();
    outcome = { ...sanitized, session: snapshot.session, observation: { requestedAt, respondedAt },
      requestAttempted: true, responseReceived: true, responseBodyReceived: true };
  } catch (error) { failure = error; failed = true; }
  finally {
    if (snapshot) try { snapshot.close(); } catch (error) {
      if (!failed) { failure = error; failed = true; }
    }
  }
  if (failed) {
    const code = failure instanceof ShiftError && typeof failure.code === 'string' && CODE.test(failure.code) &&
      !snapshot?.secrets.some(secret => failure.code.includes(secret)) ? failure.code :
      failure?.name === 'TimeoutError' || signal?.aborted && signal.reason?.name === 'TimeoutError'
        ? deadlineLimited ? 'RUN_DEADLINE_EXCEEDED' : 'GAME_OBSERVER_TIMEOUT' : 'GAME_OBSERVER_UNAVAILABLE';
    throw new ShiftError(code, MESSAGE, {
      requestAttempted, responseReceived, responseBodyReceived, retryOperation: false, phase,
    });
  }
  return outcome;
}
