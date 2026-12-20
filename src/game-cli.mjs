import { gameAdvice } from './workers/game-diagnostics.mjs';
import { discoverProject } from './profile-composition.mjs';
import { createExecutionContext } from './execution-context.mjs';
import { fail, requireValue } from './errors.mjs';
import { formatBounded, detailWriter, readDetailPage } from './format.mjs';
import { GAME_OPERATIONS, runGameCommand } from './game.mjs';
import { runGameCheckpointCLI } from './game-checkpoint-cli.mjs';
import { runGameImageOutput } from './game-image-output.mjs';
import { runGameObserverCLI } from './game-observer-cli.mjs';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const GLOBAL = new Set(['project', 'agent-id', 'agent', 'help', 'version']);
const FORBIDDEN = new Set(['config', 'config-file', 'module', 'root', 'project-root',
  'profile-file', 'env', 'actor', 'provider', 'toolbox', 'platform', 'transport',
  'revision', 'assignment']);
const NO_ACTOR = new Set(['builds', 'status', 'owner-status', 'compare', 'run-report', 'capabilities', 'details']);

function gameOutput(value, profile, actor, operationContext) {
  const output = formatBounded(value, { actorId: actor?.sessionUuid, writeDetail: detailWriter(profile, { operationContext }) });
  const projected = JSON.parse(output);
  if (projected.shortened && value.kind === 'game-capabilities' && value.operationAccess) {
    return JSON.stringify({ ...projected, operationAccess: value.operationAccess, qualification: value.qualification,
      next: 'Use game details with this reference for the complete definitions.' }) + '\n';
  }
  if (!projected.detail || !projected.shortened || value.kind !== 'game-result') return output;
  const brief = { ok: value.ok, kind: value.kind, operation: value.operation, projectId: value.projectId,
    provider: value.provider, detail: projected.detail, shortened: true, imageCount: value.imageCount ?? 0,
    next: 'Use game details with this reference for the complete result before acting on omitted state.' };
  if (Array.isArray(value.providerContent)) {
    brief.textBlockCount = value.textBlockCount;
    brief.providerContent = { detailRef: projected.detail, jsonPointer: '/providerContent' };
  }
  const data = value.result;
  const retained = [];
  if (value.operation === 'compare') {
    brief.comparisonOnly = true;
    brief.next = 'Read complete text and conditions through game details before interpreting saved-run comparability.';
    if (data && typeof data === 'object' && !Array.isArray(data) && Object.hasOwn(data, 'conditions')) {
      brief.conditions = { detailRef: projected.detail, jsonPointer: '/result/conditions' };
      retained.push(['conditions', data.conditions]);
    }
    brief.text = { detailRef: projected.detail, jsonPointer: '/text' };
    retained.push(['text', value.text]);
  } else if (value.operation === 'run-report') {
    brief.savedRunOnly = true;
    brief.next = 'Saved evidence only. Use game details for the complete report; omitted fields and current game state are not established by this summary.';
    brief.report = { detailRef: projected.detail, jsonPointer: '/result' };
    brief.text = { detailRef: projected.detail, jsonPointer: '/text' };
    retained.push(['text', value.text]);
  } else if (data && typeof data === 'object' && !Array.isArray(data)) {
    for (const key of ['sessionId', 'targetId', 'pid', 'birth', 'status', 'nativeExitConfirmed', 'stopped', 'retryOperation', 'inputNeedsSnapshot', 'closeNeedsSnapshot']) {
      if (!Object.hasOwn(data, key) || !['string', 'number', 'boolean'].includes(typeof data[key])) continue;
      brief[key] = { detailRef: projected.detail, jsonPointer: '/result/' + key };
      retained.push([key, data[key]]);
    }
  }
  // Reserve every whole reference before spending the remaining budget on
  // inline values. A later reference must not erase required content metadata.
  for (const [key, fullValue] of retained) {
    const candidate = { ...brief, [key]: fullValue };
    if (Buffer.byteLength(JSON.stringify(candidate) + '\n') <= 2048) brief[key] = fullValue;
  }
  if (value.operation === 'run-report' && data && typeof data === 'object' && !Array.isArray(data)) {
    // The full report reference above remains authoritative. Copy whole source
    // values only; never derive metrics or replace missing evidence with zero.
    for (const key of ['format', 'ready', 'metric', 'peaks', 'fps', 'oom', 'kill', 'end',
      'closedUTC', 'conditions', 'error', 'source', 'label']) {
      if (!Object.hasOwn(data, key)) continue;
      const summary = { ...brief.summary, [key]: data[key] };
      if (Buffer.byteLength(JSON.stringify({ ...brief, summary }) + '\n') <= 2048) brief.summary = summary;
    }
  }
  // Keep the whole status or owner observation summary when richer results require details.
  // Required references and identifiers above retain their byte budget priority.
  if (['status', 'owner-status'].includes(value.operation) && Buffer.byteLength(value.text) <= 2048) {
    const withText = { ...brief, text: value.text };
    if (Buffer.byteLength(JSON.stringify(withText) + '\n') <= 2048) brief.text = value.text;
  }
  const encoded = JSON.stringify(brief) + '\n';
  requireValue(Buffer.byteLength(encoded) <= 2048, 'OUTPUT_ID_BUDGET_EXCEEDED',
    'The game result identifiers exceed the output budget.');
  return encoded;
}

export function gameHelp() {
  return {
    ok: true, kind: 'game-help',
    usage: ['nomera-shift game capabilities [--operation NAME] --project PATH',
      'nomera-shift game builds | status | owner-status --project PATH',
      'nomera-shift game compare --left ABSOLUTE_PATH_OR_last --right ABSOLUTE_PATH_OR_last --project PATH',
      'nomera-shift game run-report --run ABSOLUTE_PATH_OR_last --project PATH',
      'nomera-shift game start --profile BUILD_ID --agent-id UUID --project PATH',
      'nomera-shift game attach --profile BUILD_ID --pid PID --agent-id UUID --project PATH',
      'nomera-shift game snapshot | ping | capture | logs | memory | stop --session-id ID --agent-id UUID --project PATH',
      'nomera-shift game input --session-id ID --agent-id UUID --action ACTION [OPTIONS] --project PATH',
      'nomera-shift game observe | focus | close-abandoned [OPTIONS] --project PATH',
      'nomera-shift game capture | observe --image-output ABSOLUTE_NEW_FILE [OPTIONS] --project PATH',
      'nomera-shift game details details:UUID [--offset N] --project PATH',
      'nomera-shift game checkpoint list | create | show | inspect [OPTIONS] --project PATH',
      'nomera-shift game observer COMMAND [OPTIONS] --project PATH'],
    operations: GAME_OPERATIONS,
    policy: 'The current project profile selects the trusted provider and enabled operations. Its original native, session and lock checks remain authoritative.',
    capabilities: 'Provider definitions and platform restrictions are available through game capabilities. Configuration does not prove a running or ready game.',
    recovery: 'Inspect the same session after an unknown outcome; no game command retries a provider operation automatically.',
  };
}

function actorFrom(flags, env, required) {
  const id = flags['agent-id'] ?? env.NOMERA_SHIFT_SESSION_ID;
  if (id === undefined) {
    requireValue(!required, 'AGENT_ID_REQUIRED', 'Provide your own session UUID with --agent-id or NOMERA_SHIFT_SESSION_ID.');
    return undefined;
  }
  requireValue(typeof id === 'string' && UUID.test(id), 'AGENT_ID_REQUIRED', 'Provide a valid session UUID.');
  const name = flags.agent ?? env.NOMERA_SHIFT_AGENT ?? 'session-' + id.slice(0, 8);
  requireValue(typeof name === 'string' && name.trim() && name.length <= 200,
    'AGENT_NAME_INVALID', 'The agent name must contain 1–200 characters.');
  return { sessionUuid: id.toLowerCase(), name };
}

function safeCode(error) {
  return typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,95}$/.test(error.code)
    ? error.code : 'GAME_REQUEST_FAILED';
}

export async function runGameCLI({ flags, positional }, { cwd = process.cwd(), env = process.env, operationContext } = {}) {
  if (positional[1] === 'observer') return runGameObserverCLI({ flags, positional }, { cwd, env, operationContext });
  if (positional[1] === 'checkpoint') return runGameCheckpointCLI({ flags, positional }, { cwd, env, operationContext });
  let profile;
  let operation = positional[1];
  let completed;
  let imageRequestEntered = false;
  let savedImage;
  try {
    if (flags.help || operation === undefined || operation === 'help') {
      return { output: formatBounded(gameHelp()), exitCode: 0 };
    }
    requireValue(GAME_OPERATIONS.includes(operation) || ['capabilities', 'details'].includes(operation),
      'GAME_COMMAND_UNKNOWN', 'Unknown game operation.');
    requireValue(positional.length === (operation === 'details' ? 3 : 2),
      'GAME_ARGUMENTS_INVALID', 'Use game operation options; paths and code are not positional game arguments.');
    const imageOutput = flags['image-output'];
    if (Object.hasOwn(flags, 'image-output')) requireValue(['capture', 'observe'].includes(operation) &&
      typeof imageOutput === 'string' && imageOutput.length > 0,
    'GAME_ARGUMENTS_INVALID', '--image-output accepts a new absolute image filename for capture or observe only.');
    for (const key of Object.keys(flags)) requireValue(!FORBIDDEN.has(key),
      'GAME_ARGUMENTS_INVALID', 'Game commands do not accept provider configuration overrides.');
    if (flags.project !== undefined) requireValue(typeof flags.project === 'string' && flags.project.length > 0,
      'GAME_PROJECT_REQUIRED', 'Use a nonempty --project path.');
    const actor = actorFrom(flags, env, !NO_ACTOR.has(operation));
    const context = createExecutionContext({ operationContext });
    profile = discoverProject(cwd, flags.project, { capability: 'game' }, { operationContext: context });
    if (operation === 'details') {
      requireValue(Object.keys(flags).every(key => GLOBAL.has(key) || key === 'offset'),
        'GAME_ARGUMENTS_INVALID', 'game details accepts only its detail reference and offset.');
      const raw = flags.offset ?? '0';
      requireValue(/^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)),
        'GAME_ARGUMENTS_INVALID', 'The detail offset must be a nonnegative integer.');
      const value = readDetailPage(profile, positional[2], { offset: Number(raw), operationContext: context });
      return { output: formatBounded(value), exitCode: 0 };
    }
    if (operation === 'capabilities') requireValue(Object.keys(flags).every(key => GLOBAL.has(key) || key === 'operation'),
      'GAME_ARGUMENTS_INVALID', 'game capabilities accepts only an operation filter.');
    const argv = [];
    for (const [key, value] of Object.entries(flags)) {
      if (!GLOBAL.has(key) && key !== 'image-output') {
        requireValue(typeof value === 'string', 'GAME_ARGUMENTS_INVALID', 'Game options require explicit values.');
        argv.push('--' + key, value);
      }
    }
    if (actor && !NO_ACTOR.has(operation)) argv.push('--agent-id', actor.sessionUuid);
    if (imageOutput !== undefined) {
      imageRequestEntered = true;
      savedImage = await runGameImageOutput(profile, operation, {}, { actor, argv, file: imageOutput, operationContext: context });
      return { output: JSON.stringify(savedImage.receipt) + '\n', exitCode: savedImage.exitCode, content: savedImage.content };
    }
    completed = await runGameCommand(profile, operation, operation === 'capabilities' && flags.operation !== undefined ? { operation: flags.operation } : {}, { actor, operationContext: context,
      ...(operation === 'capabilities' ? {} : { argv }) });
    const output = gameOutput(completed.value, profile, actor, context);
    return { output, exitCode: completed.exitCode, content: completed.content };
  } catch (error) {
    const details = error?.name === 'ShiftError' ? error.details : undefined;
    const providerCalled = imageRequestEntered
      ? savedImage?.receipt?.providerCalled ?? (typeof details?.providerCalled === 'boolean' ? details.providerCalled : null)
      : completed !== undefined || details?.providerCalled === true;
    const code = completed || savedImage ? 'GAME_RESULT_OUTPUT_FAILED' : safeCode(error);
    const advice = providerCalled === false ? gameAdvice(code) : undefined;
    const value = {
      ok: false, kind: 'game-error', operation: typeof operation === 'string' && operation.length <= 64 ? operation : null,
      error: advice ? { code, ...advice } : { code, message: savedImage
        ? 'The image client returned, but its output could not be returned. Inspect the existing result and image artifact before another action.'
        : completed
        ? 'The game provider returned, but output could not be saved. Inspect the same session or process before another action.'
        : 'The game request failed. Check this code, current project policy and the same session before another action.' },
      providerCalled, retryOperation: false,
      ...(providerCalled !== false ? { operationOutcome: savedImage
        ? savedImage.receipt.operationOutcome ?? 'client-result-output-unavailable'
        : completed ? 'provider-returned-output-unavailable' : details?.operationOutcome ?? 'unknown' } : {}),
      ...(savedImage?.receipt?.detail ? { gameDetail: savedImage.receipt.detail } : {}),
    };
    if (details) for (const key of ['phase', 'dispatchResultReceived', 'originalCode']) {
      if (details[key] !== undefined) value[key] = details[key];
    }
    // Never attempt another detail write while recovering from an output failure.
    return { output: formatBounded(value), exitCode: 1 };
  }
}
