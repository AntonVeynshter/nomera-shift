import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { fail, requireValue, ShiftError } from './errors.mjs';
import { loadProject } from './profile-composition.mjs';
import { noSymlinkPath, checkPathIdentities } from './paths.mjs';
import { gameFile, operationAccess, providerMetadata } from './workers/game-diagnostics.mjs';
import { createToolboxGameProvider } from './game-toolbox.mjs';
import { createExecutionContext, requireExecutionBudget } from './execution-context.mjs';

export const GAME_OPERATIONS = Object.freeze([
  'builds', 'status', 'owner-status', 'owner-claim', 'compare', 'run-report', 'start', 'attach', 'observe',
  'snapshot', 'input', 'focus', 'ping', 'capture', 'logs', 'memory', 'stop', 'close-abandoned',
]);
export const GAME_STATE_OPERATIONS = Object.freeze([
  'owner-claim', 'start', 'attach', 'input', 'focus', 'ping', 'stop', 'close-abandoned',
]);
const KNOWN = new Set(GAME_OPERATIONS);
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const HASH = /^[a-f0-9]{64}$/i;
const CODE = /^[A-Z][A-Z0-9_]{0,95}$/;
const plain = value => value !== null && typeof value === 'object' &&
  !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const digest = value => createHash('sha256').update(value).digest('hex');
const RESERVED = new Set(['config', 'configFile', 'module', 'root', 'project', 'projectRoot',
  'profileFile', 'env', 'actor', 'provider', 'toolbox', 'platform', 'transport']);

function jsonCopy(value, code, limit = 1024 * 1024) {
  let encoded;
  try { encoded = JSON.stringify(value); }
  catch { fail(code, 'The game provider returned a value that is not serializable.'); }
  requireValue(typeof encoded === 'string' && Buffer.byteLength(encoded) <= limit,
    code, 'The game provider returned an unsupported or oversized value.');
  return JSON.parse(encoded);
}

const samePinState = (left, right) => ['dev', 'ino', 'size', 'mode', 'nlink', 'uid', 'mtimeNs', 'ctimeNs']
  .every(key => left[key] === right[key]);

// Hash original bytes through the established bounded descriptor-read pattern.
// The extra byte detects growth without reading the remaining file.
function readPhase(operationContext, read) {
  requireExecutionBudget(operationContext);
  const value = read();
  requireExecutionBudget(operationContext);
  return value;
}

function readPinBytes(file, identities, { maxBytes, invalidCode, changedCode, operationContext }) {
  checkPathIdentities(identities, { operationContext });
  const named = readPhase(operationContext, () => fs.lstatSync(file, { bigint: true }));
  requireValue(named.isFile() && named.size >= 0n && named.size <= BigInt(maxBytes),
    invalidCode, 'The pinned game file is not a bounded regular file.');
  const expected = identities.at(-1);
  requireValue(String(named.dev) === expected.dev && String(named.ino) === expected.ino,
    'PATH_CHANGED_DURING_READ', 'A path component changed during verification.');
  requireExecutionBudget(operationContext);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  let primary, failed = false;
  try {
    const opened = readPhase(operationContext, () => fs.fstatSync(fd, { bigint: true }));
    requireValue(opened.isFile() && samePinState(named, opened),
      changedCode, 'The pinned game file changed during verification.');
    const buffer = Buffer.alloc(Number(named.size) + 1);
    let used = 0;
    while (used < buffer.length) {
      const count = readPhase(operationContext, () => fs.readSync(fd, buffer, used, buffer.length - used, used));
      if (count === 0) break;
      used += count;
    }
    requireValue(used === Number(named.size) &&
      samePinState(named, readPhase(operationContext, () => fs.fstatSync(fd, { bigint: true }))),
      changedCode, 'The pinned game file changed during verification.');
    checkPathIdentities(identities, { operationContext });
    requireValue(samePinState(named, readPhase(operationContext, () => fs.lstatSync(file, { bigint: true }))),
      changedCode, 'The pinned game file changed during verification.');
    return buffer.subarray(0, used);
  } catch (error) { failed = true; primary = error; throw error; }
  finally {
    try { fs.closeSync(fd); }
    catch (cleanupError) {
      if (!failed) throw cleanupError;
      try { if (primary instanceof Error) primary.cleanupError = cleanupError; }
      catch { /* Cleanup annotation must not replace the primary failure. */ }
    }
  }
}

function profilePin(profile, operationContext) {
  const identities = noSymlinkPath(profile.root, profile.profileFile, { operationContext });
  const bytes = readPinBytes(profile.profileFile, identities, {
    maxBytes: 65536, invalidCode: 'GAME_PROFILE_INVALID', changedCode: 'GAME_PROFILE_CHANGED', operationContext,
  });
  return { identities, sha256: digest(bytes) };
}

function checkProfile(profile, pin, operationContext) {
  const bytes = readPinBytes(profile.profileFile, pin.identities, {
    maxBytes: 65536, invalidCode: 'GAME_PROFILE_CHANGED', changedCode: 'GAME_PROFILE_CHANGED', operationContext,
  });
  requireValue(digest(bytes) === pin.sha256,
    'GAME_PROFILE_CHANGED', 'The project profile changed while preparing this operation. Inspect current permissions before trying again.');
}

function modulePin(profile, operationContext) {
  const configured = profile.game.module;
  requireValue(typeof configured === 'string' && configured.length > 0 && configured.length <= 4096 &&
    !configured.includes('\0') && !/^[a-z][a-z0-9+.-]*:\/\//i.test(configured),
  'GAME_PROVIDER_INVALID', 'The game module must be a configured local file.');
  requireValue(typeof profile.game.sha256 === 'string' && HASH.test(profile.game.sha256),
    'GAME_PROVIDER_INVALID', 'Pin the game provider entry module with its SHA-256.');
  const file = path.resolve(profile.root, configured);
  const identities = noSymlinkPath(path.parse(file).root, file, { operationContext });
  const bytes = readPinBytes(file, identities, {
    maxBytes: 1024 * 1024, invalidCode: 'GAME_PROVIDER_INVALID', changedCode: 'GAME_PROVIDER_CHANGED', operationContext,
  });
  requireValue(digest(bytes) === profile.game.sha256.toLowerCase(),
    'GAME_PROVIDER_CHANGED', 'The configured game provider entry does not match its SHA-256.');
  return { file, identities, sha256: profile.game.sha256.toLowerCase() };
}

function checkModule(pin, operationContext) {
  const bytes = readPinBytes(pin.file, pin.identities, {
    maxBytes: 1024 * 1024, invalidCode: 'GAME_PROVIDER_CHANGED', changedCode: 'GAME_PROVIDER_CHANGED', operationContext,
  });
  requireValue(digest(bytes) === pin.sha256,
    'GAME_PROVIDER_CHANGED', 'The game provider entry changed while preparing this operation.');
}

function checkOperationContext(context) {
  if (context === undefined) return;
  requireValue(plain(context), 'GAME_OPERATION_CONTEXT_INVALID',
    'An internal operation context must provide a synchronous active-operation check or an execution budget.');
  if (typeof context.check !== 'function' && typeof context.remainingMs === 'function') {
    requireExecutionBudget(context);
    return;
  }
  requireValue(typeof context.check === 'function',
    'GAME_OPERATION_CONTEXT_INVALID', 'An internal operation context must provide a synchronous active-operation check.');
  const result = context.check();
  requireValue(!result || typeof result.then !== 'function',
    'GAME_OPERATION_CONTEXT_INVALID', 'The internal active-operation check must be synchronous.');
}

async function moduleProvider(profile, operationContext, executionContext, discovery) {
  const pin = gameFile('GAME_PROVIDER_MISSING', () => modulePin(profile, executionContext));
  const url = pathToFileURL(pin.file);
  url.searchParams.set('shiftSha256', pin.sha256);
  requireExecutionBudget(executionContext);
  const loaded = await (discovery ? providerMetadata(() => import(url.href)) : import(url.href));
  checkOperationContext(operationContext);
  requireExecutionBudget(executionContext);
  checkModule(pin, executionContext);
  requireValue(loaded.gameProviderApiVersion === 1 && typeof loaded.createGameProvider === 'function',
    'GAME_PROVIDER_INVALID', 'A game module must export gameProviderApiVersion 1 and createGameProvider.');
  const create = () => loaded.createGameProvider({
    projectId: profile.projectId, projectRoot: profile.root,
    configuration: jsonCopy(profile.game.configuration ?? {}, 'GAME_PROVIDER_INVALID', 65536),
  });
  const driver = await (discovery ? providerMetadata(create) : create());
  checkOperationContext(operationContext);
  requireExecutionBudget(executionContext);
  return { driver, check: () => checkModule(pin, executionContext) };
}
function configuredOperations(profile) {
  const game = profile.game;
  requireValue(plain(game) && ['toolbox', 'module'].includes(game.adapter),
    'GAME_NOT_CONFIGURED', 'Configure a trusted project game provider. No game operation was requested.');
  requireValue(Array.isArray(game.operations) && game.operations.length <= GAME_OPERATIONS.length &&
    game.operations.every(value => typeof value === 'string' && KNOWN.has(value)) &&
    new Set(game.operations).size === game.operations.length,
  'GAME_PROFILE_INVALID', 'game.operations must explicitly list the permitted game operations.');
  return new Set(game.operations);
}

function safeError(error, { providerCalled = false, operation } = {}) {
  const code = typeof error?.code === 'string' && CODE.test(error.code) ? error.code : 'GAME_PROVIDER_FAILED';
  const diagnostics = {};
  if (['dispatch', 'post-observation'].includes(error?.phase)) diagnostics.phase = error.phase;
  if (typeof error?.dispatchResultReceived === 'boolean') diagnostics.dispatchResultReceived = error.dispatchResultReceived;
  if (typeof error?.originalCode === 'string' && CODE.test(error.originalCode)) diagnostics.originalCode = error.originalCode;
  const operationKnown = typeof operation === 'string'
    && (KNOWN.has(operation) || operation === 'capabilities');
  const details = {
    ...(operationKnown ? { operation } : {}),
    providerCalled, retryOperation: false,
    ...(providerCalled ? { operationOutcome: GAME_STATE_OPERATIONS.includes(operation) ? 'unknown' : 'unavailable' } : {}),
    ...diagnostics,
  };
  const failure = new ShiftError(code, providerCalled
    ? 'The configured game provider did not return a verified result. Inspect the same session or process before another action.'
    : 'The game request or configured provider was refused before its execution method was called. Check the command and current project configuration.',
  details);
  if (error?.cleanupError) failure.cleanupError = error.cleanupError;
  return failure;
}

function prepareInput(input, actor) {
  requireValue(plain(input) && Reflect.ownKeys(input).every(key => typeof key === 'string'),
    'GAME_ARGUMENTS_INVALID', 'Game arguments must be a plain object with string keys.');
  for (const key of Object.keys(input)) requireValue(!RESERVED.has(key),
    'GAME_ARGUMENTS_INVALID', 'Callers cannot override game provider configuration.');
  const copy = jsonCopy(input, 'GAME_ARGUMENTS_INVALID', 16384);
  requireValue(Object.keys(copy).length === Object.keys(input).length,
    'GAME_ARGUMENTS_INVALID', 'Game arguments must contain supported JSON values.');
  if (actor !== undefined) {
    requireValue(plain(actor) && typeof actor.sessionUuid === 'string' && UUID.test(actor.sessionUuid),
      'AGENT_ID_REQUIRED', 'Provide your own session UUID.');
    if (copy.agentId !== undefined) requireValue(typeof copy.agentId === 'string' &&
      copy.agentId.toLowerCase() === actor.sessionUuid.toLowerCase(),
    'GAME_ACTOR_MISMATCH', 'The game argument agentId must match the current actor.');
  }
  return copy;
}

function resultEnvelope(result, operation, profile) {
  requireValue(plain(result) && typeof result.text === 'string' && Buffer.byteLength(result.text) <= 1024 * 1024 &&
    Number.isInteger(result.code) && result.code >= 0 && result.code <= 255,
  'GAME_PROVIDER_RESULT_INVALID', 'The game provider returned an invalid result envelope.');
  const value = {
    ok: result.code === 0, kind: 'game-result', projectId: profile.projectId,
    operation, provider: profile.game.adapter, text: result.text,
    ...(operation === 'compare' ? { comparisonOnly: true } : {}),
    ...(operation === 'run-report' ? { savedRunOnly: true } : {}),
    ...(result.structuredContent !== undefined ? { result: jsonCopy(result.structuredContent, 'GAME_PROVIDER_RESULT_INVALID') } : {}),
  };
  const images = [];
  const providerContent = [];
  let textBytes = Buffer.byteLength(result.text);
  let textBlockCount = 0;
  if (result.content !== undefined) {
    requireValue(Array.isArray(result.content) && result.content.length <= 4,
      'GAME_PROVIDER_RESULT_INVALID', 'The game provider returned an invalid content collection.');
    for (const item of result.content) {
      if (plain(item) && item.type === 'text') {
        requireValue(typeof item.text === 'string',
          'GAME_PROVIDER_RESULT_INVALID', 'The game provider returned an invalid text block.');
        textBytes += Buffer.byteLength(item.text);
        requireValue(textBytes <= 1024 * 1024,
          'GAME_PROVIDER_RESULT_INVALID', 'The game provider returned too much text.');
        providerContent.push({ type: 'text', text: item.text });
        textBlockCount += 1;
        continue;
      }
      requireValue(plain(item) && item.type === 'image' &&
        ['image/png', 'image/jpeg', 'image/webp'].includes(item.mimeType) &&
        typeof item.data === 'string' && item.data.length <= 24 * 1024 * 1024 &&
        /^[A-Za-z0-9+/]*={0,2}$/.test(item.data),
      'GAME_PROVIDER_RESULT_INVALID', 'Only bounded text and image blocks may accompany a game result.');
      providerContent.push({ type: 'image', imageIndex: images.length, mimeType: item.mimeType });
      images.push({ type: 'image', mimeType: item.mimeType, data: item.data });
    }
  }
  if (textBlockCount) {
    value.providerContent = providerContent;
    value.textBlockCount = textBlockCount;
  }
  if (images.length) value.imageCount = images.length;
  return { value, exitCode: result.code, content: images };
}

/**
 * Load current project policy for every request. Provider code and its dependency
 * package are trusted local code, not a sandbox. No task store is opened here.
 * argv is CLI data only; the provider's existing parser remains authoritative.
 * operationContext is a trusted caller's additional cancellation/deadline check,
 * never a policy grant or input argument. Once execute is entered, cancellation
 * cannot establish that the provider or the native game made no change.
 */
export async function runGameCommand(project, operation, input = {}, { actor, argv, operationContext } = {}) {
  let providerCalled = false;
  try {
    checkOperationContext(operationContext);
    const executionContext = createExecutionContext(operationContext && typeof operationContext.remainingMs === 'function'
      ? { operationContext } : {});
    requireExecutionBudget(executionContext);
    requireValue(KNOWN.has(operation) || operation === 'capabilities',
      'GAME_COMMAND_UNKNOWN', 'Unknown game operation.');
    const root = typeof project === 'string' ? project : project?.root;
    requireValue(typeof root === 'string' && root.length > 0, 'GAME_PROJECT_REQUIRED', 'Select a project for game operations.');
    const canonicalRoot = gameFile('GAME_PROJECT_MISSING',
      () => readPhase(executionContext, () => fs.realpathSync.native(path.resolve(root))));
    const pin = gameFile('GAME_PROFILE_MISSING', () => profilePin({
      root: canonicalRoot, profileFile: path.join(canonicalRoot, '.nomera-shift', 'profile.json'),
    }, executionContext));
    const profile = loadProject(canonicalRoot, { capability: 'game' },
      { operationContext: executionContext });
    checkProfile(profile, pin, executionContext);
    if (typeof project === 'object') requireValue(project.projectId === profile.projectId,
      'GAME_PROJECT_CHANGED', 'The project identity changed before this request.');
    const operations = configuredOperations(profile);
    requireValue(operation === 'capabilities' || operations.has(operation),
      'GAME_OPERATION_NOT_ALLOWED', 'This operation is not enabled by the current project game profile.');
    const prepared = argv === undefined ? prepareInput(input, actor) : null;
    if (argv !== undefined) requireValue(Array.isArray(argv) && argv.length <= 64 &&
      argv.every(value => typeof value === 'string' && Buffer.byteLength(value) <= 8192),
    'GAME_ARGUMENTS_INVALID', 'Use bounded game command options.');
    const loaded = profile.game.adapter === 'toolbox'
      ? { driver: await createToolboxGameProvider(profile), check: () => {} }
      : await moduleProvider(profile, operationContext, executionContext, operation === 'capabilities');
    checkOperationContext(operationContext);
    requireExecutionBudget(executionContext);
    const provider = loaded.driver;
    requireValue(provider && ['parse', 'validate', 'execute', 'describe'].every(key => typeof provider[key] === 'function'),
      'GAME_PROVIDER_INVALID', 'The game provider must supply parse, validate, execute and describe.');
    checkProfile(profile, pin, executionContext);
    loaded.check();
    if (operation === 'capabilities') {
      requireValue(plain(input) && Object.keys(input).every(key => key === 'operation') &&
        (input.operation === undefined || KNOWN.has(input.operation)),
      'GAME_ARGUMENTS_INVALID', 'Capabilities accepts only a known operation filter.');
      const definitions = jsonCopy(await providerMetadata(() => provider.describe(input.operation)), 'GAME_PROVIDER_RESULT_INVALID');
      checkOperationContext(operationContext);
      checkProfile(profile, pin, executionContext);
      loaded.check();
      return { value: { ok: true, kind: 'game-capabilities', projectId: profile.projectId,
        provider: profile.game.adapter, enabledOperations: [...operations], ...operationAccess(input.operation, operations),
        qualification: 'Configured operations do not prove native readiness or platform support.',
        definitions }, exitCode: 0, content: [] };
    }
    requireExecutionBudget(executionContext);
    const parsed = argv === undefined ? prepared : await provider.parse(operation, [...argv]);
    checkOperationContext(operationContext);
    requireExecutionBudget(executionContext);
    const normalized = await provider.validate(operation, parsed);
    checkOperationContext(operationContext);
    requireExecutionBudget(executionContext);
    prepareInput(normalized, actor);
    if (!['builds', 'status', 'owner-status', 'compare', 'run-report'].includes(operation)) requireValue(typeof normalized.agentId === 'string' && UUID.test(normalized.agentId),
      'AGENT_ID_REQUIRED', 'Game session operations require the current agent UUID.');
    if (prepared?.agentId !== undefined) requireValue(normalized.agentId === prepared.agentId.toLowerCase(),
      'GAME_ACTOR_MISMATCH', 'The provider changed the requested session identity.');
    checkProfile(profile, pin, executionContext);
    loaded.check();
    checkOperationContext(operationContext);
    requireExecutionBudget(executionContext);
    providerCalled = true;
    const result = await provider.execute(operation, normalized);
    return resultEnvelope(result, operation, profile);
  } catch (error) {
    throw safeError(error, { providerCalled, operation });
  }
}
