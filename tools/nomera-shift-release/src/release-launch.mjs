import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { ShiftError, requireValue } from './errors.mjs';
import { checkPathIdentities } from './paths.mjs';
import { plainPath } from './release-prepare.mjs';
import { inspectCurrentRelease } from './release-install.mjs';

const STARTUP_MESSAGES = Object.freeze({
  MCP_LAUNCH_ARGUMENTS_INVALID: 'Use launch-mcp --config ABS_PATH and optionally the --agent-id UUID --agent NAME pair.',
  MCP_LAUNCH_ACTOR_INVALID: 'Use an explicit UUID and a nonblank caller name of at most 200 UTF-16 units.',
  MCP_LAUNCH_CONFIG_INVALID: 'Use a launch config with schemaVersion 1, installRoot and one existing projectPath.',
  MCP_PROJECT_UNAVAILABLE: 'The selected existing project directory is unavailable.',
  DEPLOYMENT_NOT_INSTALLED: 'Select an existing adopted installation with a current release.',
  UNSUPPORTED_DEPLOYMENT_POINTER: 'The installation needs its explicit legacy adoption procedure before this launch.',
  DEPLOYMENT_CURRENT_CONFLICT: 'The selected current release changed during verification. Start a new connection.',
  DEPLOYMENT_ENTRY_UNAVAILABLE: 'The current qualified package does not include the supported MCP entry.',
  PACKAGE_HOST_MISMATCH: 'The selected current package does not match this host.',
  PACKAGE_NODE_UNSUPPORTED: 'The selected Node runtime does not meet the current package requirement.',
  MCP_LAUNCH_FAILED: 'The current MCP connection could not be started. Inspect the selected installation and project.',
});

/** Fixed bounded stderr metadata only; never echo paths, config fields or exceptions. */
export function mcpLaunchError(error) {
  let code = 'MCP_LAUNCH_FAILED';
  try {
    const descriptor = Object.getOwnPropertyDescriptor(error, 'code');
    const candidate = descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
    if (typeof candidate === 'string' && Object.hasOwn(STARTUP_MESSAGES, candidate)) code = candidate;
  } catch { /* No getters, inherited codes or raw exception text. */ }
  return { status: 'failed', code, message: STARTUP_MESSAGES[code] };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const argumentError = () => new ShiftError('MCP_LAUNCH_ARGUMENTS_INVALID', STARTUP_MESSAGES.MCP_LAUNCH_ARGUMENTS_INVALID);
const actorError = () => new ShiftError('MCP_LAUNCH_ACTOR_INVALID', STARTUP_MESSAGES.MCP_LAUNCH_ACTOR_INVALID);

function ownDescriptors(value, allowed, required, invalid) {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) throw invalid();
    const keys = Reflect.ownKeys(value);
    if (keys.some(key => typeof key !== 'string' || !allowed.includes(key)) ||
        required.some(key => !keys.includes(key))) throw invalid();
    const descriptors = Object.create(null);
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor) throw invalid();
      descriptors[key] = descriptor;
    }
    return descriptors;
  } catch { throw invalid(); }
}
function copyActor(value) {
  const descriptors = ownDescriptors(value, ['sessionUuid', 'name'], ['sessionUuid', 'name'], actorError);
  if (!Object.hasOwn(descriptors.sessionUuid, 'value') || !Object.hasOwn(descriptors.name, 'value'))
    throw actorError();
  const sessionUuid = descriptors.sessionUuid.value, name = descriptors.name.value;
  if (typeof sessionUuid !== 'string' || sessionUuid.length !== 36 || !UUID.test(sessionUuid) ||
      typeof name !== 'string' || !name.trim() || name.length > 200 ||
      name.startsWith('--') || name.includes('\0'))
    throw actorError();
  return Object.freeze({ sessionUuid: sessionUuid.toLowerCase(), name });
}
function copyStartup(value) {
  const descriptors = ownDescriptors(value, ['actor'], [], argumentError);
  if (!Object.hasOwn(descriptors, 'actor')) return Object.freeze({});
  if (!Object.hasOwn(descriptors.actor, 'value')) throw argumentError();
  return Object.freeze({ actor: copyActor(descriptors.actor.value) });
}

/** Only launch-mcp uses this argv grammar. No config file or project is read. */
export function parseCurrentMcpArguments(args) {
  const values = [];
  try {
    if (!Array.isArray(args) || Object.getPrototypeOf(args) !== Array.prototype) throw argumentError();
    const length = Object.getOwnPropertyDescriptor(args, 'length')?.value;
    if (![2, 4, 6].includes(length) || Reflect.ownKeys(args).length !== length + 1) throw argumentError();
    for (let index = 0; index < length; index++) {
      const descriptor = Object.getOwnPropertyDescriptor(args, String(index));
      if (!descriptor || !Object.hasOwn(descriptor, 'value') || typeof descriptor.value !== 'string')
        throw argumentError();
      values.push(descriptor.value);
    }
  } catch { throw argumentError(); }
  const flags = new Map();
  for (let index = 0; index < values.length; index += 2) {
    const flag = values[index], value = values[index + 1];
    if (!['--config', '--agent-id', '--agent'].includes(flag) || flags.has(flag) ||
        !value || value.startsWith('--')) throw argumentError();
    flags.set(flag, value);
  }
  const configPath = flags.get('--config');
  if (typeof configPath !== 'string' || configPath.includes('\0') || !path.isAbsolute(configPath) ||
      flags.has('--agent-id') !== flags.has('--agent')) throw argumentError();
  const startup = copyStartup(flags.has('--agent-id')
    ? { actor: { sessionUuid: flags.get('--agent-id'), name: flags.get('--agent') } }
    : {});
  return Object.freeze({ configPath, startup });
}

/**
 * One foreground connection. Re-resolve current only at the next invocation;
 * this child keeps its selected immutable entry through later pointer changes.
 * Its inherited stdio is the protocol; the launcher emits no success payload.
 */
export async function launchCurrentMcp(options = {}, startup = {}) {
  // Snapshot caller authority before inspecting config, project or current selection.
  const fixedStartup = copyStartup(startup);
  const actor = Object.hasOwn(fixedStartup, 'actor') ? fixedStartup.actor : undefined;
  requireValue(options && typeof options === 'object' && !Array.isArray(options) &&
    options.schemaVersion === 1 && Object.keys(options).every(key => ['schemaVersion', 'installRoot', 'projectPath'].includes(key)) &&
    typeof options.installRoot === 'string' && path.isAbsolute(options.installRoot) &&
    typeof options.projectPath === 'string' && path.isAbsolute(options.projectPath),
  'MCP_LAUNCH_CONFIG_INVALID', STARTUP_MESSAGES.MCP_LAUNCH_CONFIG_INVALID);
  let project;
  try { project = plainPath(options.projectPath, true); }
  catch { throw new ShiftError('MCP_PROJECT_UNAVAILABLE', STARTUP_MESSAGES.MCP_PROJECT_UNAVAILABLE); }
  const selected = inspectCurrentRelease({ installRoot: options.installRoot, relativeEntry: 'bin/nomera-shift-mcp.mjs' });
  checkPathIdentities(project.identities);
  selected.recheck();

  return new Promise((resolve, reject) => {
    let child, finished = false, requestedSignal;
    const cleanup = () => {
      process.removeListener('SIGINT', interrupt);
      process.removeListener('SIGTERM', terminate);
    };
    const forward = signal => {
      requestedSignal = signal;
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        try { child.kill(signal); } catch { failed(); }
      }
    };
    const interrupt = () => forward('SIGINT'), terminate = () => forward('SIGTERM');
    const failed = () => {
      if (finished) return;
      finished = true; cleanup();
      reject(new ShiftError('MCP_LAUNCH_FAILED', STARTUP_MESSAGES.MCP_LAUNCH_FAILED));
    };
    process.on('SIGINT', interrupt); process.on('SIGTERM', terminate);
    try {
      child = spawn(process.execPath, [selected.entry, '--project', project.path,
        ...(actor === undefined ? [] : ['--agent-id', actor.sessionUuid, '--agent', actor.name])],
        { cwd: selected.directory, stdio: 'inherit', shell: false, windowsHide: true });
    } catch { failed(); return; }
    child.once('error', failed);
    child.once('spawn', () => { if (requestedSignal) forward(requestedSignal); });
    child.once('close', (code, signal) => {
      if (finished) return;
      finished = true; cleanup();
      const exitCode = Number.isInteger(code) && code >= 0 ? code :
        (Number.isInteger(os.constants.signals?.[signal]) ? 128 + os.constants.signals[signal] : 1);
      resolve({ exitCode, signal, releaseId: selected.releaseId, currentSha256: selected.currentSha256 });
    });
  });
}
