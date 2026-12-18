import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ShiftError, requireValue } from './errors.mjs';
import { createExecutionContext, requireExecutionBudget, isExecutionControlError } from './execution-context.mjs';
import { loadProject } from './profile-composition.mjs';
import { checkPathIdentities, noSymlinkPath } from './paths.mjs';
import { queryOrdinaryObserver } from './game-observer-transport.mjs';

export const GAME_OBSERVER_COMMANDS = Object.freeze([
  'observer_status', 'snapshot', 'story_state', 'find', 'material', 'bounds',
  'memory_owners', 'load_phases', 'shader_programs', 'frame_functions',
]);
const COMMANDS = new Set(GAME_OBSERVER_COMMANDS);
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const SESSION_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const CODE = /^[A-Z][A-Z0-9_]{0,95}$/;
const plain = value => value !== null && typeof value === 'object' &&
  !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const ownKeys = value => Reflect.ownKeys(value);
const hash = value => createHash('sha256').update(value).digest('hex');
const sameState = (left, right) => ['dev', 'ino', 'mode', 'nlink', 'uid', 'size', 'mtimeNs', 'ctimeNs']
  .every(key => left[key] === right[key]);

function currentProject(project, operationContext) {
  const observe = invoke => {
    requireExecutionBudget(operationContext);
    const value = invoke();
    requireExecutionBudget(operationContext);
    return value;
  };
  const given = typeof project === 'string' ? project : project?.root;
  requireValue(typeof given === 'string' && given.length > 0,
    'GAME_PROJECT_REQUIRED', 'Select a project for observer requests.');
  const root = observe(() => fs.realpathSync.native(path.resolve(given)));
  const file = path.join(root, '.nomera-shift', 'profile.json');
  const identities = noSymlinkPath(root, file, {}, { operationContext });
  let recorded;
  const read = () => {
    checkPathIdentities(identities, { operationContext });
    const named = observe(() => fs.lstatSync(file, { bigint: true }));
    requireValue(named.isFile() && named.size > 0n && named.size <= 65536n,
      'GAME_OBSERVER_PROFILE_INVALID', 'The current profile must be a bounded regular file.');
    if (recorded) requireValue(sameState(recorded, named),
      'GAME_PROFILE_CHANGED', 'The observer profile changed during this request.');
    requireExecutionBudget(operationContext);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    let failed = false;
    try {
      requireExecutionBudget(operationContext);
      requireValue(sameState(named, observe(() => fs.fstatSync(fd, { bigint: true }))),
        'GAME_PROFILE_CHANGED', 'The profile changed while opening it.');
      const bytes = Buffer.alloc(Number(named.size));
      let offset = 0;
      while (offset < bytes.length) {
        const count = observe(() => fs.readSync(fd, bytes, offset, bytes.length - offset, offset));
        if (!count) break;
        offset += count;
      }
      requireValue(offset === bytes.length && sameState(named, observe(() => fs.fstatSync(fd, { bigint: true }))) &&
        sameState(named, observe(() => fs.lstatSync(file, { bigint: true }))),
      'GAME_PROFILE_CHANGED', 'The profile changed while reading it.');
      checkPathIdentities(identities, { operationContext });
      recorded ??= named;
      return bytes;
    } catch (error) { failed = true; throw error; }
    finally {
      try { fs.closeSync(fd); }
      catch (error) { if (!failed) throw error; }
    }
  };
  const expected = hash(read());
  const check = () => {
    try {
      requireValue(hash(read()) === expected, 'GAME_PROFILE_CHANGED', 'The observer policy changed.');
    } catch (error) {
      if (isExecutionControlError(error)) throw error;
      throw new ShiftError('GAME_PROFILE_CHANGED', 'The current observer policy could not be verified.');
    }
  };
  const profile = loadProject(root, { capability: 'game' }, { operationContext });
  check();
  if (typeof project === 'object') requireValue(project.projectId === profile.projectId,
    'GAME_PROJECT_CHANGED', 'The project identity changed before this request.');
  return { profile, check };
}

function localPath(value) {
  requireValue(typeof value === 'string' && value.length > 0 && value.length <= 32768 &&
    path.isAbsolute(value) && path.resolve(value) === value && !/^[/\\]{2}/.test(value) &&
    !/\p{Cc}/u.test(value) && !value.split(/[/\\]+/).includes('..') &&
    !value.slice(path.parse(value).root.length).includes(':') &&
    Buffer.from(value, 'utf8').toString('utf8') === value,
  'GAME_OBSERVER_PROFILE_INVALID', 'Configure normalized absolute local observer paths.');
  return value;
}

function configured(profile) {
  const selected = profile.game?.observer;
  requireValue(plain(selected), 'GAME_OBSERVER_NOT_CONFIGURED',
    'Configure an explicitly admitted observer session in this project.');
  const allowed = new Set(['protocol', 'descriptorFile', 'allowedRoots', 'expectedSession', 'commands', 'timeoutMs']);
  requireValue(ownKeys(selected).every(key => typeof key === 'string' && allowed.has(key)) &&
    selected.protocol === 'ordinary-v2', 'GAME_OBSERVER_PROFILE_INVALID',
  'Select the supported ordinary-v2 observer protocol and explicit profile fields.');
  const descriptorFile = localPath(selected.descriptorFile);
  requireValue(Array.isArray(selected.allowedRoots) && selected.allowedRoots.length >= 1 &&
    selected.allowedRoots.length <= 8, 'GAME_OBSERVER_PROFILE_INVALID',
  'Configure one to eight independent observer descriptor roots.');
  const allowedRoots = selected.allowedRoots.map(value => {
    const root = localPath(value);
    requireValue(root !== path.parse(root).root, 'GAME_OBSERVER_PROFILE_INVALID',
      'A filesystem volume is not an observer descriptor root.');
    return root;
  });
  const session = selected.expectedSession;
  requireValue(plain(session) && ownKeys(session).length === 4 &&
    ['pid', 'owner', 'label', 'sessionId'].every(key => Object.hasOwn(session, key)) &&
    Number.isSafeInteger(session.pid) && session.pid > 0 &&
    typeof session.owner === 'string' && SESSION_UUID.test(session.owner) &&
    typeof session.sessionId === 'string' && SESSION_UUID.test(session.sessionId) &&
    typeof session.label === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(session.label),
  'GAME_OBSERVER_PROFILE_INVALID', 'Bind the admitted descriptor to its exact recorded session.');
  requireValue(Array.isArray(selected.commands) && selected.commands.length <= GAME_OBSERVER_COMMANDS.length &&
    selected.commands.every(value => typeof value === 'string' && COMMANDS.has(value)) &&
    new Set(selected.commands).size === selected.commands.length,
  'GAME_OBSERVER_PROFILE_INVALID', 'List each permitted observer command explicitly.');
  const timeoutMs = selected.timeoutMs ?? 1500;
  requireValue(Number.isInteger(timeoutMs) && timeoutMs >= 250 && timeoutMs <= 25000,
    'GAME_OBSERVER_PROFILE_INVALID', 'Observer timeout must be between 250 and 25000 milliseconds.');
  return { protocol: 'ordinary-v2', descriptorFile, allowedRoots,
    expectedSession: { pid: session.pid, owner: session.owner, label: session.label, sessionId: session.sessionId },
    commands: [...selected.commands], timeoutMs };
}

function argumentsFor(command, input) {
  requireValue(plain(input) && ownKeys(input).every(key => typeof key === 'string'),
    'GAME_OBSERVER_ARGUMENTS_INVALID', 'Observer arguments must be a plain JSON object.');
  // These strict argument contracts are the existing observerTools schemas
  // by AntonVeynshter. Importing the original server
  // would start stdio; no MCP server or Zod dependency is needed here.
  const allowed = {
    snapshot: ['scene'],
    story_state: ['limit', 'offset', 'keys', 'prefix'],
    find: ['scene', 'name', 'material', 'limit', 'offset'],
    material: ['id', 'scene'],
    bounds: ['id', 'scene'],
    memory_owners: ['owner', 'limit', 'offset'],
    load_phases: ['limit', 'offset'],
    shader_programs: ['name', 'limit', 'offset'],
    frame_functions: ['limit', 'offset'],
  }[command] || [];
  requireValue(ownKeys(input).length === Object.keys(input).length &&
    ownKeys(input).every(key => allowed.includes(key)),
    'GAME_OBSERVER_ARGUMENTS_INVALID', 'This command received an unsupported observer argument.');
  let copied, raw;
  try { raw = JSON.stringify(input); copied = JSON.parse(raw); }
  catch { throw new ShiftError('GAME_OBSERVER_ARGUMENTS_INVALID', 'Use bounded serializable observer arguments.'); }
  requireValue(plain(copied) && Buffer.byteLength(raw) <= 8192 &&
    Object.keys(copied).every(key => allowed.includes(key)) &&
    Object.keys(copied).length === Object.keys(input).length,
    'GAME_OBSERVER_ARGUMENTS_INVALID', 'Use bounded complete JSON arguments.');
  const has = key => Object.hasOwn(copied, key);
  const string = (key, min, max) => requireValue(!has(key) ||
    (typeof copied[key] === 'string' && copied[key].length >= min && copied[key].length <= max),
  'GAME_OBSERVER_ARGUMENTS_INVALID', 'An observer string is outside its supported bounds.');
  if (['snapshot', 'find', 'material', 'bounds'].includes(command)) string('scene', 1, 256);
  if (['material', 'bounds'].includes(command)) {
    requireValue(has('id'), 'GAME_OBSERVER_ARGUMENTS_INVALID', 'This observer command requires an authored object ID.');
    string('id', 1, 256);
  }
  if (command === 'find') {
    string('name', 1, 200);
    string('material', 1, 200);
  }
  if (command === 'memory_owners') string('owner', 0, 128);
  if (command === 'shader_programs') string('name', 0, 128);
  if (['story_state', 'find', 'memory_owners', 'load_phases', 'shader_programs', 'frame_functions'].includes(command)) {
    const offsetMax = command === 'find' ? Number.MAX_SAFE_INTEGER : 4096;
    for (const [key, min, max] of [['limit', 1, 8], ['offset', 0, offsetMax]]) {
      requireValue(!has(key) || (Number.isSafeInteger(copied[key]) && copied[key] >= min && copied[key] <= max),
        'GAME_OBSERVER_ARGUMENTS_INVALID', 'An observer page bound is invalid.');
    }
  }
  if (command === 'story_state') {
    string('prefix', 0, 128);
    requireValue(!has('keys') || (Array.isArray(copied.keys) && copied.keys.length <= 8 &&
      copied.keys.every(key => typeof key === 'string' && key.length >= 1 && key.length <= 128)),
    'GAME_OBSERVER_ARGUMENTS_INVALID', 'Use at most eight bounded authored-state keys.');
  }
  return copied;
}

/**
 * Read one explicitly configured ordinary observer endpoint. This API never
 * discovers sessions, probes PIDs, acquires a native slot, or retries a request.
 * Current project policy selects descriptor, recorded identity and commands.
 * Descriptor/request identity is not OS process birth or actual owner proof.
 */
export async function runGameObserver(project, command, input = {}, options = {}) {
  let entered = false;
  let completed;
  try {
    requireValue(COMMANDS.has(command) || command === 'capabilities',
      'GAME_OBSERVER_COMMAND_UNKNOWN', 'Unknown observer command.');
    requireValue(plain(options) && ownKeys(options).every(key => key === 'actor' || key === 'operationContext'),
      'GAME_OBSERVER_OPTIONS_INVALID', 'Observer callers may supply attribution and the original operation context.');
    const actor = options.actor;
    requireValue(actor === undefined || (plain(actor) &&
      typeof actor.sessionUuid === 'string' && UUID.test(actor.sessionUuid)),
    'AGENT_ID_REQUIRED', 'Provide your own session UUID for attribution.');
    const operationContext = createExecutionContext({ operationContext: options.operationContext });
    const args = argumentsFor(command, input);
    const current = currentProject(project, operationContext);
    const selection = configured(current.profile);
    current.check();
    const common = { projectId: current.profile.projectId, protocol: selection.protocol,
      readOnly: true, retryOperation: false, processIdentityVerified: false, nativeOwnershipVerified: false,
      ...(actor ? { reportedAgentSessionUid: actor.sessionUuid.toLowerCase() } : {}) };
    if (command === 'capabilities') return {
      value: { ok: true, kind: 'game-observer-capabilities', ...common,
        commands: selection.commands, requestAttempted: false, responseReceived: false,
        responseBodyReceived: false, nativeAcceptance: false,
        note: 'Configured commands do not prove a running, admitted or fresh game session.' }, exitCode: 0,
    };
    requireValue(selection.commands.includes(command), 'GAME_OBSERVER_COMMAND_NOT_ALLOWED',
      'This observer command is not enabled by current project policy.');
    entered = true;
    completed = await queryOrdinaryObserver(selection, command, args, {
      checkPolicy: current.check, operationContext,
    });
    try { current.check(); }
    catch (error) {
      // The transport has already verified this result. An expired budget
      // prevents another policy read; it does not erase the known observation.
      if (!isExecutionControlError(error) || error.code !== 'RUN_DEADLINE_EXCEEDED') throw error;
    }
    const observed = completed;
    return { value: { ok: true, kind: 'game-observer-result', ...common, command,
      requestAttempted: observed.requestAttempted, responseReceived: observed.responseReceived,
      responseBodyReceived: observed.responseBodyReceived,
      recordedSession: observed.session, observation: observed.observation,
      cacheFreshness: 'unreported', actionEffect: 'unverified', resultRedacted: observed.resultRedacted === true,
      identityEvidence: command === 'observer_status' ? 'descriptor-and-status-reply' : 'descriptor-and-request',
      result: observed.result }, exitCode: 0 };
  } catch (error) {
    const source = error?.name === 'ShiftError' ? error.details : undefined;
    const flag = key => typeof source?.[key] === 'boolean' ? source[key] :
      typeof completed?.[key] === 'boolean' ? completed[key] : entered ? null : false;
    const code = typeof error?.code === 'string' && CODE.test(error.code)
      ? error.code : 'GAME_OBSERVER_FAILED';
    throw new ShiftError(code, 'The observer result is unavailable. Check current policy and the same session before another request.', {
      requestAttempted: flag('requestAttempted'), responseReceived: flag('responseReceived'),
      responseBodyReceived: flag('responseBodyReceived'), retryOperation: false,
      phase: ['preflight', 'request', 'post-observation'].includes(source?.phase)
        ? source.phase : completed ? 'post-observation' : entered ? 'request' : 'preflight',
    });
  }
}
