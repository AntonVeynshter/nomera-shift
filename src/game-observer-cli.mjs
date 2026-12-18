import { discoverProject } from './profile-composition.mjs';
import { createExecutionContext } from './execution-context.mjs';
import { requireValue } from './errors.mjs';
import { detailWriter, formatBounded } from './format.mjs';
import { GAME_OBSERVER_COMMANDS, runGameObserver } from './game-observer.mjs';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const GLOBAL = new Set(['project', 'agent-id', 'agent', 'help', 'version']);
const ARGUMENTS = {
  observer_status: [], snapshot: ['scene'], story_state: ['keys', 'prefix', 'limit', 'offset'], capabilities: [],
  find: ['scene', 'name', 'material', 'limit', 'offset'], material: ['id', 'scene'], bounds: ['id', 'scene'],
  memory_owners: ['owner-tag', 'limit', 'offset'], load_phases: ['limit', 'offset'],
  shader_programs: ['name', 'limit', 'offset'], frame_functions: ['limit', 'offset'],
};

export function gameObserverHelp() {
  return { ok: true, kind: 'game-observer-help',
    usage: [
      'nomera-shift game observer capabilities --project PATH',
      'nomera-shift game observer observer_status --project PATH [--agent-id YOUR_UUID]',
      'nomera-shift game observer snapshot [--scene NAME] --project PATH',
      'nomera-shift game observer story_state [--keys JSON_ARRAY] [--prefix TEXT] [--limit N] [--offset N] --project PATH',
      'nomera-shift game observer find [--scene NAME] [--name TEXT] [--material TEXT] [--limit N] [--offset N] --project PATH',
      'nomera-shift game observer material | bounds --id ID [--scene NAME] --project PATH',
      'nomera-shift game observer memory_owners [--owner-tag LOGICAL_TAG] [--limit N] [--offset N] --project PATH',
      'nomera-shift game observer shader_programs [--name TEXT] [--limit N] [--offset N] --project PATH',
      'nomera-shift game observer load_phases | frame_functions [--limit N] [--offset N] --project PATH',
    ],
    policy: 'The current profile selects one explicitly admitted observer descriptor and exact recorded session. This interface performs no discovery or native ownership transfer.',
    evidence: 'Cached state and retained diagnostics do not prove process identity, actual owner, freshness or a game action. owner-tag is a logical allocation filter.',
    recovery: 'Each call makes at most one request. A refusal or lost response causes no automatic retry, resume or owner-route fallback.',
  };
}

function output(value, profile, operationContext) {
  const full = JSON.stringify(value) + '\n';
  if (Buffer.byteLength(full) <= 2048) return full;
  const detail = detailWriter(profile, { operationContext })(value);
  const { result, ...metadata } = value;
  const brief = { ...metadata, result: { detailRef: detail, jsonPointer: '/result' },
    detail, shortened: true, next: 'Use game details with this reference for the complete sanitized result.' };
  const encoded = JSON.stringify(brief) + '\n';
  requireValue(Buffer.byteLength(encoded) <= 2048, 'OUTPUT_ID_BUDGET_EXCEEDED',
    'The observer metadata exceeds the output budget.');
  return encoded;
}

export async function runGameObserverCLI({ flags, positional }, { cwd = process.cwd(), env = process.env, operationContext } = {}) {
  const command = positional[2];
  let completed;
  try {
    if (flags.help || command === undefined || command === 'help') {
      return { output: formatBounded(gameObserverHelp()), exitCode: 0 };
    }
    requireValue(Object.hasOwn(ARGUMENTS, command), 'GAME_OBSERVER_COMMAND_UNKNOWN', 'Unknown observer command.');
    requireValue(positional.length === 3 && Object.keys(flags).every(key => GLOBAL.has(key) || ARGUMENTS[command].includes(key)),
      'GAME_OBSERVER_ARGUMENTS_INVALID', 'Use the documented command arguments; endpoint and session configuration cannot be supplied by callers.');
    requireValue(flags.project === undefined || (typeof flags.project === 'string' && flags.project.length > 0),
      'GAME_PROJECT_REQUIRED', 'Select a nonempty project path.');
    const args = {};
    for (const key of ARGUMENTS[command]) {
      if (!Object.hasOwn(flags, key)) continue;
      requireValue(typeof flags[key] === 'string', 'GAME_OBSERVER_ARGUMENTS_INVALID', 'Observer options require explicit values.');
      if (key === 'keys') {
        requireValue(Buffer.byteLength(flags[key]) <= 8192, 'GAME_OBSERVER_ARGUMENTS_INVALID', 'The keys array is too large.');
        try { args.keys = JSON.parse(flags.keys); }
        catch { requireValue(false, 'GAME_OBSERVER_ARGUMENTS_INVALID', 'Supply --keys as a JSON array.'); }
      } else if (['limit', 'offset'].includes(key)) {
        requireValue(/^\d+$/.test(flags[key]) && Number.isSafeInteger(Number(flags[key])),
          'GAME_OBSERVER_ARGUMENTS_INVALID', 'Observer page options must be nonnegative integers.');
        args[key] = Number(flags[key]);
      } else args[key === 'owner-tag' ? 'owner' : key] = flags[key];
    }
    const id = flags['agent-id'] ?? env.NOMERA_SHIFT_SESSION_ID;
    let actor;
    if (id !== undefined) {
      requireValue(typeof id === 'string' && UUID.test(id), 'AGENT_ID_REQUIRED', 'Use your own session UUID.');
      actor = { sessionUuid: id.toLowerCase() };
    }
    if (flags.agent !== undefined) requireValue(actor && typeof flags.agent === 'string' &&
      flags.agent.trim().length > 0 && flags.agent.length <= 200,
    'AGENT_NAME_INVALID', 'An agent name requires valid actor attribution.');
    const context = createExecutionContext({ operationContext });
    const profile = discoverProject(cwd, flags.project, { capability: 'game' }, { operationContext: context });
    completed = await runGameObserver(profile, command, args, { actor, operationContext: context });
    return { output: output(completed.value, profile, context), exitCode: completed.exitCode };
  } catch (error) {
    const details = error?.name === 'ShiftError' ? error.details : undefined;
    const knownFlag = key => completed ? completed.value[key] :
      typeof details?.[key] === 'boolean' || details?.[key] === null ? details[key] : false;
    const value = { ok: false, kind: 'game-observer-error',
      command: GAME_OBSERVER_COMMANDS.includes(command) || command === 'capabilities' ? command : null,
      error: { code: completed ? 'GAME_OBSERVER_OUTPUT_FAILED' :
        typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,95}$/.test(error.code) ? error.code : 'GAME_OBSERVER_FAILED',
      message: completed
        ? 'The observer returned, but output could not be saved or returned. No request was repeated.'
        : 'No verified observer result is available. Inspect this code and the current session policy.' },
      requestAttempted: knownFlag('requestAttempted'), responseReceived: knownFlag('responseReceived'),
      responseBodyReceived: knownFlag('responseBodyReceived'), retryOperation: false,
      cacheFreshness: 'unreported', actionEffect: 'unverified', nativeOwnershipVerified: false,
      processIdentityVerified: false,
      ...(details?.phase ? { phase: details.phase } : {}),
    };
    return { output: formatBounded(value), exitCode: 1 };
  }
}
