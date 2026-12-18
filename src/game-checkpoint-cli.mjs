import fs from 'node:fs';
import path from 'node:path';
import { discoverProject, loadProject } from './profile-composition.mjs';
import { createExecutionContext, requireExecutionBudget } from './execution-context.mjs';
import { requireValue, ShiftError } from './errors.mjs';
import { formatBounded, detailWriter } from './format.mjs';
import { isWithin, noSymlinkPath, checkPathIdentities } from './paths.mjs';
import { VERSION } from './version.mjs';
import {
  createGameTestCheckpoint, readGameTestCheckpoint, inspectGameTestCheckpoint,
  listGameTestCheckpoints,
} from './game-test-checkpoint.mjs';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const REFERENCE = /^game-checkpoint:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}:[a-f0-9]{64}$/i;
const GLOBAL = new Set(['project', 'agent-id', 'agent', 'help', 'version']);
const ACTIONS = new Set(['create', 'show', 'inspect', 'list', 'help']);
const MAX_CONTEXT_BYTES = 32768;

function actorFrom(flags, env, required) {
  const id = flags['agent-id'] ?? env.NOMERA_SHIFT_SESSION_ID;
  if (id === undefined) {
    requireValue(!required, 'AGENT_ID_REQUIRED', 'Provide your own session UUID.');
    return undefined;
  }
  requireValue(typeof id === 'string' && UUID.test(id), 'AGENT_ID_REQUIRED', 'Provide a valid session UUID.');
  const name = flags.agent ?? env.NOMERA_SHIFT_AGENT ?? 'session-' + id.slice(0, 8);
  requireValue(typeof name === 'string' && name.trim() && name.length <= 200,
    'AGENT_NAME_INVALID', 'The agent name must contain 1–200 characters.');
  return { sessionUuid: id.toLowerCase(), name };
}

function sameFile(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size &&
    left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

// This is a bounded context-file read within existing artifact roots, not an
// evidence reader. References inside the returned JSON are never opened here.
function readContext(project, reference, operationContext) {
  requireValue(typeof reference === 'string' && reference.length > 0 && reference.length <= 4096 &&
    !/[\x00-\x1f\x7f]/.test(reference) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(reference),
  'GAME_CHECKPOINT_CONTEXT_INVALID', 'Select a local bounded JSON context file.');
  const runtime = { operationContext };
  const observe = invoke => {
    requireExecutionBudget(operationContext);
    const result = invoke();
    requireExecutionBudget(operationContext);
    return result;
  };
  const closeReadDescriptor = (descriptor, file, failed, failure) => {
    try { fs.closeSync(descriptor); }
    catch (error) {
      if (!failed) throw error;
      // Keep the exact primary refusal; cleanup remains an additional fact.
      try {
        if (failure instanceof Error) failure.cleanupErrors = [...(failure.cleanupErrors ?? []), {
          phase: 'close', file, code: error?.code ?? 'IO_ERROR', message: error?.message ?? String(error),
        }];
      } catch { /* Cleanup reporting must not replace the primary failure. */ }
    }
    if (!failed) requireExecutionBudget(operationContext);
  };
  // Pin before reloading: a profile discovered earlier is not authority for
  // reading context from an artifact root that has since been revoked.
  const profileFile = path.join(project.root, '.nomera-shift', 'profile.json');
  const profileIdentities = noSymlinkPath(project.root, profileFile, {}, runtime);
  let profileStat;
  const readProfileBytes = () => {
    checkPathIdentities(profileIdentities, runtime);
    const named = observe(() => fs.lstatSync(profileFile, { bigint: true }));
    requireValue(named.isFile() && named.size > 0n && named.size <= 65536n,
      'GAME_PROFILE_INVALID', 'The project profile must be a bounded regular file.');
    if (profileStat) requireValue(sameFile(profileStat, named),
      'GAME_PROFILE_CHANGED', 'The project profile changed while reading checkpoint context.');
    requireExecutionBudget(operationContext);
    const descriptor = fs.openSync(profileFile, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    let failed = false, failure;
    try {
      requireExecutionBudget(operationContext);
      requireValue(sameFile(named, observe(() => fs.fstatSync(descriptor, { bigint: true }))),
        'GAME_PROFILE_CHANGED', 'The project profile changed while opening it.');
      const bytes = Buffer.alloc(Number(named.size));
      let offset = 0;
      while (offset < bytes.length) {
        const count = observe(() => fs.readSync(descriptor, bytes, offset, bytes.length - offset, offset));
        if (count === 0) break;
        offset += count;
      }
      requireValue(offset === bytes.length &&
        sameFile(named, observe(() => fs.fstatSync(descriptor, { bigint: true }))) &&
        sameFile(named, observe(() => fs.lstatSync(profileFile, { bigint: true }))),
      'GAME_PROFILE_CHANGED', 'The project profile changed while reading it.');
      checkPathIdentities(profileIdentities, runtime);
      profileStat ??= named;
      return bytes;
    } catch (error) { failed = true; failure = error; throw error; }
    finally { closeReadDescriptor(descriptor, profileFile, failed, failure); }
  };
  const profilePin = readProfileBytes();
  const checkProfile = () => requireValue(profilePin.equals(readProfileBytes()),
    'GAME_PROFILE_CHANGED', 'The project profile changed while reading checkpoint context.');
  const profile = loadProject(project.root, { capability: 'game' }, { operationContext });
  checkProfile();
  requireValue(profile.projectId === project.projectId,
    'GAME_PROJECT_CHANGED', 'The project identity changed before reading checkpoint context.');
  const file = path.resolve(profile.root, reference);
  const roots = profile.resolvedArtifactRoots.filter(root => isWithin(root.declared, file))
    .sort((left, right) => right.declared.length - left.declared.length);
  requireValue(roots.length > 0, 'GAME_CHECKPOINT_CONTEXT_OUTSIDE_ROOTS',
    'The context file is outside the configured artifact roots.');
  const root = roots[0];
  const identities = noSymlinkPath(root.declared, file, {}, runtime);
  const real = observe(() => fs.realpathSync.native(file));
  requireValue(isWithin(root.real, real), 'GAME_CHECKPOINT_CONTEXT_OUTSIDE_ROOTS',
    'The context file resolves outside the configured artifact roots.');
  const named = observe(() => fs.lstatSync(file, { bigint: true }));
  requireValue(named.isFile() && named.size > 0n && named.size <= BigInt(MAX_CONTEXT_BYTES),
    'GAME_CHECKPOINT_CONTEXT_INVALID', 'The context file must be a regular JSON file of at most 32768 bytes.');
  checkProfile();
  requireExecutionBudget(operationContext);
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  let failed = false, failure;
  try {
    requireExecutionBudget(operationContext);
    requireValue(sameFile(named, observe(() => fs.fstatSync(descriptor, { bigint: true }))),
      'GAME_CHECKPOINT_CONTEXT_CHANGED', 'The context file changed while opening it.');
    const bytes = Buffer.alloc(Number(named.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = observe(() => fs.readSync(descriptor, bytes, offset, bytes.length - offset, offset));
      if (count === 0) break;
      offset += count;
    }
    requireValue(offset === bytes.length &&
      sameFile(named, observe(() => fs.fstatSync(descriptor, { bigint: true }))) &&
      sameFile(named, observe(() => fs.lstatSync(file, { bigint: true }))),
    'GAME_CHECKPOINT_CONTEXT_CHANGED', 'The context file changed while reading it.');
    checkPathIdentities(identities, runtime);
    requireValue(observe(() => fs.realpathSync.native(file)) === real, 'GAME_CHECKPOINT_CONTEXT_CHANGED',
      'The context path changed while reading it.');
    checkProfile();
    requireExecutionBudget(operationContext);
    let value;
    try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    catch { requireValue(false, 'GAME_CHECKPOINT_CONTEXT_INVALID', 'The context file must contain valid UTF-8 JSON.'); }
    // The checkpoint API owns exact field, string and evidence-reference limits.
    requireExecutionBudget(operationContext);
    return value;
  } catch (error) { failed = true; failure = error; throw error; }
  finally { closeReadDescriptor(descriptor, file, failed, failure); }
}

function checkpointOutput(value, profile, actor, operationContext) {
  const output = formatBounded(value, {
    actorId: actor?.sessionUuid, writeDetail: detailWriter(profile, { operationContext }),
  });
  const projected = JSON.parse(output);
  if (!projected.shortened || !projected.detail) return output;
  if (value.kind === 'game-test-checkpoint-list') {
    const brief = {
      ok: true, kind: value.kind, source: value.source,
      detail: projected.detail, shortened: true,
      next: 'Use game details for complete record metadata and per-item errors.',
      directoryPresent: value.directoryPresent,
      pagination: value.pagination, scan: value.scan,
      items: value.items.map(item => item.state === 'verified'
        ? { state: item.state, reference: item.reference }
        : { state: 'unavailable', id: item.id }),
      nativeControlGranted: false, taskAssignmentVerified: false,
      completionInferred: false,
    };
    const summary = JSON.stringify(brief) + '\n';
    requireValue(Buffer.byteLength(summary) <= 2048,
      'GAME_CHECKPOINT_OUTPUT_LIMIT', 'The complete checkpoint page references exceed the short output budget.');
    return summary;
  }
  const brief = {
    ok: value.ok === true, kind: value.kind, detail: projected.detail, shortened: true,
    next: 'Use game details with this reference for the complete historical record and observation.',
  };
  if (typeof value.reference === 'string' && REFERENCE.test(value.reference)) brief.reference = value.reference;
  if (typeof value.requestId === 'string' && UUID.test(value.requestId)) brief.requestId = value.requestId;
  if (typeof value.replayed === 'boolean') brief.replayed = value.replayed;
  for (const key of ['nativeControlGranted', 'freshConnectionVerified', 'taskAssignmentVerified']) {
    if (value[key] === false) brief[key] = false;
  }
  if (value.gameReadiness === 'unobserved') brief.gameReadiness = 'unobserved';
  for (const key of ['nativeControlTransferred', 'taskAssignmentVerified']) {
    if (value.checkpoint?.[key] === false) brief[key] = false;
  }
  if (typeof value.recordedOwnerChanged === 'boolean' || value.recordedOwnerChanged === null) {
    brief.recordedOwnerChanged = value.recordedOwnerChanged;
  }
  if (Object.hasOwn(value, 'identityMatch')) {
    brief.identityMatch = value.identityMatch;
    if (Buffer.byteLength(JSON.stringify(brief) + '\n') > 2048) {
      brief.identityMatch = { detailRef: projected.detail, jsonPointer: '/identityMatch' };
    }
  }
  requireValue(Buffer.byteLength(JSON.stringify(brief) + '\n') <= 2048,
    'GAME_CHECKPOINT_OUTPUT_LIMIT', 'The complete checkpoint references exceed the short output budget.');
  return JSON.stringify(brief) + '\n';
}

export function checkpointHelp() {
  return {
    ok: true, kind: 'game-test-checkpoint-help',
    usage: [
      'nomera-shift game checkpoint list --project PATH [--limit N] [--after UUID]',
      'nomera-shift game checkpoint create --context-file PATH --request-id UUID --agent-id UUID --project PATH',
      'nomera-shift game checkpoint show game-checkpoint:UUID:SHA256 --project PATH',
      'nomera-shift game checkpoint inspect game-checkpoint:UUID:SHA256 --agent-id UUID --project PATH',
    ],
    context: 'A UTF-8 JSON file, at most 32768 bytes, inside current artifact roots. Required: taskId, sessionId, lastStep, nextAction. Optional: notes, claimedBuild, evidence.',
    evidence: 'At most 32 inert {ref, sha256?} references. They are reported references, never opened or accepted by this command.',
    scope: 'Creates historical testing context or compares it with a permitted status observation. It never grants native control, transfers an assignment or starts a game.',
    recovery: 'Retain the request UUID and exact context. Reusing the same request and actor may recover the stored result; a changed intent conflicts. No command retries automatically.',
    discovery: 'List finds historical references in the selected project without the previous actor or a game call. Limit 1-8, default 4; lexical UUID cursor, non-atomic directory scan.',
  };
}

export async function runGameCheckpointCLI({ flags, positional }, { cwd = process.cwd(), env = process.env, operationContext } = {}) {
  let profile;
  let action;
  let requestId;
  let createInvoked = false;
  let completed;
  try {
    requireValue(Array.isArray(positional) && positional[0] === 'game' && positional[1] === 'checkpoint',
      'GAME_CHECKPOINT_COMMAND_INVALID', 'Use game checkpoint list, create, show or inspect.');
    action = positional[2] ?? 'help';
    requireValue(ACTIONS.has(action), 'GAME_CHECKPOINT_COMMAND_INVALID', 'Unknown checkpoint operation.');
    const allowed = new Set([...GLOBAL, ...(action === 'create' ? ['context-file', 'request-id']
      : action === 'list' ? ['limit', 'after'] : [])]);
    for (const key of Object.keys(flags)) requireValue(allowed.has(key),
      'GAME_CHECKPOINT_ARGUMENTS_INVALID', 'The checkpoint operation received an unsupported option.');
    const help = flags.help === true || action === 'help';
    requireValue(positional.length <= (['show', 'inspect'].includes(action) ? 4 : 3),
      'GAME_CHECKPOINT_ARGUMENTS_INVALID', 'The checkpoint operation received extra positional arguments.');
    if (flags.version === true) return { output: formatBounded({ ok: true, version: VERSION }), exitCode: 0 };
    if (help) return { output: formatBounded(checkpointHelp()), exitCode: 0 };
    requireValue(positional.length === (['create', 'list'].includes(action) ? 3 : 4),
      'GAME_CHECKPOINT_ARGUMENTS_INVALID', 'Supply exactly the checkpoint reference required by this operation.');
    if (flags.project !== undefined) requireValue(typeof flags.project === 'string' && flags.project.length > 0,
      'GAME_PROJECT_REQUIRED', 'Select a nonempty project path.');
    const actor = actorFrom(flags, env, ['create', 'inspect'].includes(action));
    const listOptions = {};
    if (action === 'create') {
      requireValue(typeof flags['request-id'] === 'string' && UUID.test(flags['request-id']),
        'GAME_CHECKPOINT_REQUEST_ID_REQUIRED', 'Retain a request UUID before creating a checkpoint.');
      requestId = flags['request-id'].toLowerCase();
      requireValue(typeof flags['context-file'] === 'string' && flags['context-file'].length > 0,
        'GAME_CHECKPOINT_CONTEXT_INVALID', 'Select the existing JSON context file.');
    } else if (action === 'list') {
      if (flags.limit !== undefined) {
        requireValue(typeof flags.limit === 'string' && /^[1-8]$/.test(flags.limit),
          'GAME_CHECKPOINT_ARGUMENTS_INVALID', 'Use a checkpoint page limit from 1 to 8.');
        listOptions.limit = Number(flags.limit);
      }
      if (flags.after !== undefined) {
        requireValue(typeof flags.after === 'string' && UUID.test(flags.after),
          'GAME_CHECKPOINT_ARGUMENTS_INVALID', 'Use the complete checkpoint UUID returned as nextAfter.');
        listOptions.after = flags.after.toLowerCase();
      }
    } else {
      requireValue(typeof positional[3] === 'string' && REFERENCE.test(positional[3]),
        'GAME_CHECKPOINT_REFERENCE_INVALID', 'Use the complete checkpoint reference, including its SHA-256.');
    }
    const context = createExecutionContext({ operationContext });
    profile = discoverProject(cwd, flags.project, { capability: 'game' }, { operationContext: context });
    if (action === 'create') {
      const input = readContext(profile, flags['context-file'], context);
      createInvoked = true;
      completed = await createGameTestCheckpoint(profile, input, { actor, requestId, operationContext: context });
    } else if (action === 'list') {
      completed = listGameTestCheckpoints(profile, listOptions, { operationContext: context });
    } else if (action === 'show') {
      completed = await readGameTestCheckpoint(profile, positional[3], { operationContext: context });
    } else {
      completed = await inspectGameTestCheckpoint(profile, positional[3], { actor, operationContext: context });
    }
    const value = { ...completed, ...(requestId ? { requestId } : {}) };
    return { output: checkpointOutput(value, profile, actor, context), exitCode: 0 };
  } catch (error) {
    const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,95}$/.test(error.code)
      ? error.code : 'GAME_CHECKPOINT_REQUEST_FAILED';
    const value = {
      ok: false, kind: 'game-test-checkpoint-error',
      operation: ACTIONS.has(action) ? action : null,
      error: { code: completed ? 'GAME_CHECKPOINT_OUTPUT_FAILED' : code,
        message: completed
          ? 'The checkpoint operation returned, but its output could not be prepared. Inspect the same retained record.'
          : 'The checkpoint operation failed. Check this code, current project policy and the retained request identity.' },
      retryOperation: false,
      ...(requestId ? { requestId } : {}),
      ...(action === 'create' ? { createInvoked, saveOutcome: createInvoked ? 'unknown' : 'not-requested' } : {}),
    };
    if (typeof completed?.reference === 'string' && REFERENCE.test(completed.reference)) {
      value.reference = completed.reference;
    }
    if (completed?.kind === 'game-test-checkpoint-inspection') {
      // The saved reference contains history, not this completed observation.
      // Keep whole primary identities within the cap even with JSON escaping.
      const current = completed.observation;
      value.error.message = 'Output failed.';
      Object.assign(value, {
        identityMatch: completed.identityMatch,
        recordedOwnerChanged: completed.recordedOwnerChanged,
        nativeControlGranted: completed.nativeControlGranted,
        freshConnectionVerified: completed.freshConnectionVerified,
        gameReadiness: completed.gameReadiness,
        taskAssignmentVerified: completed.taskAssignmentVerified,
        observationSummary: {
          sessionId: current.sessionId, observedFrom: current.observedFrom, observedTo: current.observedTo,
          availability: current.availability, selection: current.selection, source: current.source,
          coverage: current.coverage,
          identity: current.identity === null ? null : {
            pid: current.identity.pid, birth: current.identity.birth,
            recordedAgentId: current.identity.recordedAgentId,
          },
          recordedStatus: current.recordedStatus,
          processIdentityVerified: current.processIdentityVerified,
          errorCode: current.errorCode, runtimeBuildVerified: current.runtimeBuildVerified,
        },
      });
    }
    const publication = error instanceof ShiftError && error.code === 'GAME_CHECKPOINT_SAVE_UNVERIFIED'
      ? error.details : undefined;
    if (publication?.checkpointPublished === true && publication.requestId === requestId &&
        typeof publication.reference === 'string' && REFERENCE.test(publication.reference)) {
      value.reference = publication.reference;
      value.checkpointPublished = true;
    }
    // Do not write another details file while handling an output/storage error.
    return { output: formatBounded(value), exitCode: 1 };
  }
}
