import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fail, requireValue } from './errors.mjs';
import { loadProject } from './profile-composition.mjs';
import { noSymlinkPath, checkPathIdentities, ensurePrivateDirectory, readJsonFile, writeImmutableJson } from './paths.mjs';
import { observeGameSession } from './game-status.mjs';
import { createExecutionContext, isExecutionControlError, requireExecutionBudget } from './execution-context.mjs';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const HASH = /^[a-f0-9]{64}$/;
const REFERENCE = /^game-checkpoint:([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}):([a-f0-9]{64})$/;
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
const canonical = value => Array.isArray(value) ? value.map(canonical) :
  plain(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const encoded = value => JSON.stringify(canonical(value));
const digest = value => createHash('sha256').update(encoded(value)).digest('hex');
const bytesDigest = value => createHash('sha256').update(value).digest('hex');

function keys(value, allowed, code = 'GAME_CHECKPOINT_ARGUMENTS_INVALID') {
  requireValue(plain(value) && Reflect.ownKeys(value).every(key => typeof key === 'string' && allowed.includes(key)),
    code, 'Use only the documented checkpoint fields.');
}

function text(value, maximum, { empty = false } = {}) {
  requireValue(typeof value === 'string' && Buffer.byteLength(value) <= maximum &&
    !value.includes('\0') && (empty || value.trim().length > 0),
  'GAME_CHECKPOINT_ARGUMENTS_INVALID', 'A checkpoint field is missing, invalid or too large.');
  return value;
}

function actorIdentity(actor) {
  requireValue(plain(actor) && typeof actor.sessionUuid === 'string' && UUID.test(actor.sessionUuid),
    'AGENT_ID_REQUIRED', 'Provide your own session UUID.');
  const sessionUuid = actor.sessionUuid.toLowerCase();
  const name = actor.name ?? 'session-' + sessionUuid.slice(0, 8);
  requireValue(typeof name === 'string' && name.trim() && name.length <= 200 && !name.includes('\0'),
    'AGENT_NAME_INVALID', 'Provide a bounded agent name.');
  return { sessionUuid, name };
}

function reportedContext(input) {
  keys(input, ['taskId', 'sessionId', 'lastStep', 'nextAction', 'notes', 'claimedBuild', 'evidence']);
  const evidence = input.evidence ?? [];
  requireValue(Array.isArray(evidence) && evidence.length <= 32,
    'GAME_CHECKPOINT_ARGUMENTS_INVALID', 'Use at most 32 inert evidence references.');
  const result = {
    taskId: text(input.taskId, 128),
    sessionId: text(input.sessionId, 128),
    lastStep: text(input.lastStep, 4096),
    nextAction: text(input.nextAction, 4096),
    notes: text(input.notes ?? '', 8192, { empty: true }),
    claimedBuild: input.claimedBuild == null ? null : text(input.claimedBuild, 1024),
    evidence: evidence.map(item => {
      keys(item, ['ref', 'sha256']);
      const ref = text(item.ref, 2048);
      if (item.sha256 === undefined) return { ref };
      requireValue(typeof item.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(item.sha256),
        'GAME_CHECKPOINT_ARGUMENTS_INVALID', 'An evidence digest must be SHA-256.');
      return { ref, sha256: item.sha256.toLowerCase() };
    }),
  };
  requireValue(Buffer.byteLength(encoded(result)) <= 32768,
    'GAME_CHECKPOINT_ARGUMENTS_INVALID', 'The complete reported context exceeds 32 KiB.');
  return result;
}

function readPhase(operationContext, invoke) {
  if (operationContext !== undefined) requireExecutionBudget(operationContext);
  const value = invoke();
  if (operationContext !== undefined) requireExecutionBudget(operationContext);
  return value;
}

function loadCurrent(project, operationContext) {
  const runtime = operationContext === undefined ? {} : { operationContext };
  const givenRoot = typeof project === 'string' ? project : project?.root;
  requireValue(typeof givenRoot === 'string' && givenRoot.length > 0,
    'GAME_PROJECT_REQUIRED', 'Select a project for checkpoint operations.');
  const root = readPhase(operationContext, () => fs.realpathSync.native(path.resolve(givenRoot)));
  const file = path.join(root, '.nomera-shift', 'profile.json');
  const identities = noSymlinkPath(root, file, {}, runtime);
  const stat = readPhase(operationContext, () => fs.lstatSync(file));
  requireValue(stat.isFile() && stat.size <= 65536,
    'GAME_PROFILE_INVALID', 'The project profile must be a bounded regular file.');
  const sha256 = bytesDigest(readPhase(operationContext, () => fs.readFileSync(file)));
  checkPathIdentities(identities, runtime);
  const profile = loadProject(root, { capability: 'game' }, runtime);
  if (typeof project === 'object') requireValue(project.projectId === profile.projectId,
    'GAME_PROJECT_CHANGED', 'The project identity changed before this request.');
  const check = () => {
    checkPathIdentities(identities, runtime);
    requireValue(bytesDigest(readPhase(operationContext, () => fs.readFileSync(file))) === sha256,
      'GAME_PROFILE_CHANGED', 'The project profile changed during checkpoint preparation.');
    checkPathIdentities(identities, runtime);
  };
  check();
  return { profile, check };
}

function recordFile(profile, id) {
  return path.join(profile.privateRoot, 'game-checkpoints', id + '.json');
}

function validateRecord(record, profile, id) {
  keys(record, ['schemaVersion', 'kind', 'id', 'projectId', 'createdAt', 'recordedBy', 'reported',
    'observation', 'nativeControlTransferred', 'taskAssignmentVerified', 'sha256'], 'GAME_CHECKPOINT_RECORD_INVALID');
  requireValue(record.schemaVersion === 1 && record.kind === 'game-test-checkpoint' &&
    record.id === id && record.projectId === profile.projectId &&
    record.nativeControlTransferred === false && record.taskAssignmentVerified === false &&
    typeof record.createdAt === 'string' && Number.isFinite(Date.parse(record.createdAt)),
  'GAME_CHECKPOINT_RECORD_INVALID', 'The checkpoint record identity or schema is invalid.');
  const { sha256, ...body } = record;
  requireValue(typeof sha256 === 'string' && HASH.test(sha256) && digest(body) === sha256,
    'GAME_CHECKPOINT_CHANGED', 'The checkpoint content no longer matches its saved digest.');
  try {
    requireValue(encoded(actorIdentity(record.recordedBy)) === encoded(record.recordedBy) &&
      encoded(reportedContext(record.reported)) === encoded(record.reported),
    'GAME_CHECKPOINT_RECORD_INVALID', 'The checkpoint fields are not normalized.');
  } catch {
    fail('GAME_CHECKPOINT_RECORD_INVALID', 'The checkpoint reporter or reported context is invalid.');
  }
  const observation = record.observation;
  requireValue(plain(observation) && observation.kind === 'game-session-observation' &&
    observation.sessionId === record.reported.sessionId &&
    ['observed', 'unavailable'].includes(observation.availability) &&
    ['found', 'missing', 'ambiguous', 'invalid', 'unavailable'].includes(observation.selection) &&
    observation.freshConnectionVerified === false && observation.gameReadiness === 'unobserved' &&
    observation.nativeControlGranted === false && observation.runtimeBuildVerified === false &&
    (observation.identity === null || (plain(observation.identity) &&
      observation.identity.sessionId === record.reported.sessionId &&
      (observation.identity.pid === null || (Number.isSafeInteger(observation.identity.pid) && observation.identity.pid > 0)) &&
      (observation.identity.birth === null || (typeof observation.identity.birth === 'string' && observation.identity.birth.length > 0)))),
  'GAME_CHECKPOINT_RECORD_INVALID', 'The saved observation is not a supported checkpoint observation.');
  return record;
}

function readRecord(profile, id, expectedSha256, operationContext) {
  let record;
  try {
    record = readJsonFile(recordFile(profile, id), { root: profile.root, maxBytes: 65536 },
      operationContext === undefined ? undefined : { operationContext });
  } catch (error) {
    if (error?.code === 'ENOENT') fail('GAME_CHECKPOINT_NOT_FOUND', 'No checkpoint exists for this reference.');
    if (['JSON_INVALID', 'JSON_FILE_INVALID'].includes(error?.code)) {
      fail('GAME_CHECKPOINT_RECORD_INVALID', 'The checkpoint is incomplete or unreadable; it will not be overwritten.');
    }
    throw error;
  }
  validateRecord(record, profile, id);
  if (expectedSha256 !== undefined) requireValue(record.sha256 === expectedSha256,
    'GAME_CHECKPOINT_CHANGED', 'The checkpoint no longer matches the complete reference.');
  return record;
}

const referenceFor = record => 'game-checkpoint:' + record.id + ':' + record.sha256;

function replayRecord(profile, id, reported, actor, operationContext) {
  const record = readRecord(profile, id, undefined, operationContext);
  requireValue(encoded(record.reported) === encoded(reported) && encoded(record.recordedBy) === encoded(actor),
    'GAME_CHECKPOINT_CONFLICT', 'This request ID already names a different checkpoint. The existing record was not replaced.');
  return { ok: true, kind: 'game-test-checkpoint-created', reference: referenceFor(record),
    replayed: true, checkpoint: record };
}

/**
 * Store context and one permitted read-only status observation. A checkpoint is
 * neither a task assignment, a launch receipt, a verification nor native control.
 * Evidence references are caller reports and are never opened here.
 */
export async function createGameTestCheckpoint(project, input, { actor, requestId, operationContext } = {}) {
  const context = createExecutionContext({ operationContext });
  const runtime = { operationContext: context };
  requireExecutionBudget(context);
  const reporter = actorIdentity(actor);
  requireValue(typeof requestId === 'string' && UUID.test(requestId),
    'GAME_CHECKPOINT_REQUEST_ID_REQUIRED', 'Use a stable UUID request ID for this checkpoint.');
  const id = requestId.toLowerCase();
  const reported = reportedContext(input);
  const { profile, check } = loadCurrent(project, context);
  if (readPhase(context, () => fs.existsSync(recordFile(profile, id)))) {
    const replay = replayRecord(profile, id, reported, reporter, context);
    check();
    return replay;
  }
  const observation = await observeGameSession(profile, reported.sessionId,
    { actor: reporter, operationContext: context });
  check();
  const body = {
    schemaVersion: 1, kind: 'game-test-checkpoint', id, projectId: profile.projectId,
    createdAt: new Date().toISOString(), recordedBy: reporter, reported, observation,
    nativeControlTransferred: false, taskAssignmentVerified: false,
  };
  const record = { ...body, sha256: digest(body) };
  validateRecord(record, profile, id);
  const directory = ensurePrivateDirectory(profile.root, path.join('.nomera-shift', 'game-checkpoints'), runtime);
  const directoryIdentities = noSymlinkPath(profile.root, directory, {}, runtime);
  check();
  try { writeImmutableJson(directory, record, { id }, runtime); }
  catch (error) {
    if (error?.code === 'EEXIST') {
      const replay = replayRecord(profile, id, reported, reporter, context);
      check();
      return replay;
    }
    if (isExecutionControlError(error)) throw error;
    fail('GAME_CHECKPOINT_SAVE_UNVERIFIED', 'Checkpoint persistence did not return a verified result. Inspect the same request ID.',
      { requestId: id, checkpointWriteAttempted: true, retryOperation: false });
  }
  try {
    checkPathIdentities(directoryIdentities, runtime);
    check();
    readRecord(profile, id, record.sha256, context);
  } catch (error) {
    // Immutable publication returned before this verification failed. Retain
    // that known effect without starting another read after the original expiry.
    fail('GAME_CHECKPOINT_SAVE_UNVERIFIED', 'The saved checkpoint could not be verified. Preserve this request ID for recovery.',
      { requestId: id, checkpointWriteAttempted: true, checkpointPublished: true,
        reference: referenceFor(record), retryOperation: false,
        ...(isExecutionControlError(error) ? { causeCode: error.code } : {}) });
  }
  return { ok: true, kind: 'game-test-checkpoint-created', reference: referenceFor(record),
    replayed: false, checkpoint: record };
}

function parseReference(reference) {
  const match = typeof reference === 'string' ? REFERENCE.exec(reference) : null;
  requireValue(match, 'GAME_CHECKPOINT_REF_INVALID', 'Use the complete game-checkpoint:UUID:SHA256 reference.');
  return { id: match[1], sha256: match[2] };
}

export function readGameTestCheckpoint(project, reference, { operationContext } = {}) {
  const context = createExecutionContext({ operationContext });
  requireExecutionBudget(context);
  const { id, sha256 } = parseReference(reference);
  const { profile, check } = loadCurrent(project, context);
  const checkpoint = readRecord(profile, id, sha256, context);
  check();
  return { ok: true, kind: 'game-test-checkpoint', reference, checkpoint };
}

function compareIdentity(saved, current) {
  const previous = saved.identity;
  const observed = current.identity;
  if (!previous || !observed) return 'unknown';
  let missing = false;
  for (const key of ['sessionId', 'pid', 'birth']) {
    if (previous[key] == null || observed[key] == null) missing = true;
    else if (previous[key] !== observed[key]) return 'mismatch';
  }
  for (const key of ['profileId', 'targetId', 'runtime']) {
    if (previous[key] == null || observed[key] == null) {
      if (previous[key] !== observed[key]) missing = true;
    } else if (previous[key] !== observed[key]) return 'mismatch';
  }
  return !missing && current.processIdentityVerified === true ? 'matched' : 'unknown';
}

export async function inspectGameTestCheckpoint(project, reference, { actor, operationContext } = {}) {
  const context = createExecutionContext({ operationContext });
  requireExecutionBudget(context);
  const inspector = actorIdentity(actor);
  const { id, sha256 } = parseReference(reference);
  const { profile, check } = loadCurrent(project, context);
  const checkpoint = readRecord(profile, id, sha256, context);
  const observation = await observeGameSession(profile, checkpoint.reported.sessionId,
    { actor: inspector, operationContext: context });
  check();
  // Recheck the historical bytes after the provider await; never silently replace
  // a reference or follow a changed record to a different game.
  readRecord(profile, id, sha256, context);
  const before = checkpoint.observation.identity?.recordedAgentId;
  const after = observation.identity?.recordedAgentId;
  return {
    ok: true, kind: 'game-test-checkpoint-inspection', reference,
    inspectedBy: inspector, checkpoint, observation,
    identityMatch: compareIdentity(checkpoint.observation, observation),
    recordedOwnerChanged: before != null && after != null ? before !== after : null,
    nativeControlGranted: false, freshConnectionVerified: false,
    gameReadiness: 'unobserved', taskAssignmentVerified: false,
  };
}

const CHECKPOINT_LIST_NAME = /^([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\.json$/;
const CHECKPOINT_LIST_ITEM_CODES = new Set([
  'GAME_CHECKPOINT_NOT_FOUND', 'GAME_CHECKPOINT_RECORD_INVALID', 'GAME_CHECKPOINT_CHANGED',
  'SYMLINK_PATH_REFUSED',
]);
const sameCheckpointFile = (left, right) => ['dev', 'ino', 'size', 'mode', 'nlink', 'uid', 'mtimeNs', 'ctimeNs']
  .every(key => left[key] === right[key]);

function readCheckpointListRecord(profile, id, operationContext) {
  const file = recordFile(profile, id);
  const named = readPhase(operationContext, () => fs.lstatSync(file, { bigint: true }));
  requireValue(!named.isSymbolicLink(), 'SYMLINK_PATH_REFUSED', 'Checkpoint records cannot be symbolic links.');
  requireValue(named.isFile() && named.size > 0n && named.size <= 65536n,
    'GAME_CHECKPOINT_RECORD_INVALID', 'The checkpoint must be a bounded regular JSON file.');
  requireExecutionBudget(operationContext);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  let failed = false, failure;
  try {
    requireExecutionBudget(operationContext);
    const opened = readPhase(operationContext, () => fs.fstatSync(fd, { bigint: true }));
    requireValue(opened.isFile() && sameCheckpointFile(named, opened),
      'GAME_CHECKPOINT_CHANGED', 'The checkpoint changed while it was opened.');
    const buffer = Buffer.alloc(Number(named.size) + 1);
    let used = 0;
    while (used < buffer.length) {
      const count = readPhase(operationContext, () => fs.readSync(fd, buffer, used, buffer.length - used, used));
      if (count === 0) break;
      used += count;
    }
    requireValue(used === Number(named.size) &&
      sameCheckpointFile(named, readPhase(operationContext, () => fs.fstatSync(fd, { bigint: true }))) &&
      sameCheckpointFile(named, readPhase(operationContext, () => fs.lstatSync(file, { bigint: true }))),
    'GAME_CHECKPOINT_CHANGED', 'The checkpoint changed during its bounded read.');
    let record;
    try { record = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, used))); }
    catch { fail('GAME_CHECKPOINT_RECORD_INVALID', 'The checkpoint JSON is invalid.'); }
    validateRecord(record, profile, id);
    requireValue(sameCheckpointFile(named, readPhase(operationContext, () => fs.fstatSync(fd, { bigint: true }))) &&
      sameCheckpointFile(named, readPhase(operationContext, () => fs.lstatSync(file, { bigint: true }))),
    'GAME_CHECKPOINT_CHANGED', 'The checkpoint changed during validation.');
    return record;
  } catch (error) { failed = true; failure = error; throw error; }
  finally {
    try { fs.closeSync(fd); }
    catch (error) {
      if (!failed) throw error;
      try {
        if (failure instanceof Error) failure.cleanupErrors = [...(failure.cleanupErrors ?? []), {
          phase: 'close', file, code: error?.code ?? 'IO_ERROR', message: error?.message ?? String(error),
        }];
      } catch { /* Required cleanup cannot replace the primary read refusal. */ }
    }
  }
}

function checkpointListItem(profile, id, operationContext) {
  try {
    const record = readCheckpointListRecord(profile, id, operationContext);
    return { id, reference: referenceFor(record), createdAt: record.createdAt, recordedBy: record.recordedBy,
      reported: { taskId: record.reported.taskId, sessionId: record.reported.sessionId }, state: 'verified' };
  } catch (error) {
    if (isExecutionControlError(error)) throw error;
    const code = error?.code === 'ENOENT' ? 'GAME_CHECKPOINT_NOT_FOUND' :
      error?.code === 'ELOOP' ? 'SYMLINK_PATH_REFUSED' :
      CHECKPOINT_LIST_ITEM_CODES.has(error?.code) ? error.code : 'GAME_CHECKPOINT_READ_UNAVAILABLE';
    return { id, state: 'unavailable', error: { code } };
  }
}

/**
 * Discover historical local checkpoint references, without provider calls or
 * task/native authority. The bounded directory observation is not atomic; new
 * IDs inserted before an existing cursor require restarting from the beginning.
 */
export function listGameTestCheckpoints(project, options = {}, { operationContext } = {}) {
  const context = createExecutionContext({ operationContext });
  const runtime = { operationContext: context };
  requireExecutionBudget(context);
  keys(options, ['after', 'limit']);
  const limit = options.limit === undefined ? 4 : options.limit;
  requireValue(Number.isSafeInteger(limit) && limit >= 1 && limit <= 8,
    'GAME_CHECKPOINT_ARGUMENTS_INVALID', 'Use a checkpoint page limit from one to eight.');
  requireValue(options.after === undefined || (typeof options.after === 'string' && UUID.test(options.after)),
    'GAME_CHECKPOINT_ARGUMENTS_INVALID', 'The checkpoint cursor must be a UUID.');
  const after = options.after === undefined ? null : options.after.toLowerCase();
  const givenRoot = typeof project === 'string' ? project : project?.root;
  requireValue(typeof givenRoot === 'string' && givenRoot.length > 0,
    'GAME_PROJECT_REQUIRED', 'Select a project for checkpoint operations.');
  const declaredRoot = path.resolve(givenRoot);
  const projectIdentities = noSymlinkPath(path.parse(declaredRoot).root, declaredRoot, {}, runtime);
  const { profile, check } = loadCurrent(project, context);
  const parentIdentities = noSymlinkPath(path.parse(profile.privateRoot).root, profile.privateRoot, {}, runtime);
  const directory = path.join(profile.privateRoot, 'game-checkpoints');
  let directoryIdentities = null;
  const checkShared = () => {
    checkPathIdentities(projectIdentities, runtime);
    checkPathIdentities(parentIdentities, runtime);
    if (directoryIdentities) checkPathIdentities(directoryIdentities, runtime);
    check();
  };
  const result = ({ items = [], directoryPresent, scannedNames = 0, unsupportedNames = 0,
    nextAfter = null, hasMore = false }) => ({
    ok: true, kind: 'game-test-checkpoint-list', source: 'historical-local-checkpoints', items, directoryPresent,
    pagination: { order: 'checkpoint-id', after, limit, nextAfter, hasMore },
    scan: { scannedNames, unsupportedNames, reachedEnd: true, atomic: false },
    nativeControlGranted: false, taskAssignmentVerified: false, completionInferred: false,
  });
  checkShared();
  let namedDirectory;
  try { namedDirectory = readPhase(context, () => fs.lstatSync(directory, { bigint: true })); }
  catch (error) { if (error?.code !== 'ENOENT') throw error; }
  if (!namedDirectory) {
    checkShared();
    let stillMissing = false;
    try { readPhase(context, () => fs.lstatSync(directory)); }
    catch (error) { if (error?.code !== 'ENOENT') throw error; stillMissing = true; }
    requireValue(stillMissing, 'GAME_CHECKPOINT_DIRECTORY_CHANGED', 'The checkpoint directory appeared during inspection.');
    checkShared();
    return result({ directoryPresent: false });
  }
  requireValue(!namedDirectory.isSymbolicLink(), 'SYMLINK_PATH_REFUSED', 'The checkpoint directory cannot be a symbolic link.');
  requireValue(namedDirectory.isDirectory(), 'GAME_CHECKPOINT_DIRECTORY_INVALID', 'The checkpoint store must be a directory.');
  directoryIdentities = noSymlinkPath(profile.root, directory, {}, runtime);
  const currentDirectory = readPhase(context, () => fs.lstatSync(directory, { bigint: true }));
  requireValue(currentDirectory.dev === namedDirectory.dev && currentDirectory.ino === namedDirectory.ino,
    'GAME_CHECKPOINT_DIRECTORY_CHANGED', 'The checkpoint directory changed before enumeration.');
  checkShared();
  let handle, scanError, scannedNames = 0, unsupportedNames = 0;
  const candidates = [];
  try {
    requireExecutionBudget(context);
    handle = fs.opendirSync(directory, { bufferSize: 1 });
    requireExecutionBudget(context);
    for (;;) {
      const entry = readPhase(context, () => handle.readSync());
      if (entry === null) break;
      requireValue(scannedNames < 8192, 'GAME_CHECKPOINT_SCAN_LIMIT',
        'The checkpoint directory exceeds the bounded scan. No complete page or cursor was produced.');
      scannedNames += 1;
      const match = typeof entry.name === 'string' ? CHECKPOINT_LIST_NAME.exec(entry.name) : null;
      if (match) candidates.push(match[1]);
      else unsupportedNames += 1;
    }
  } catch (error) { scanError = error; }
  finally {
    try { if (handle) handle.closeSync(); }
    catch (error) { if (!scanError) scanError = error; }
  }
  if (scanError) {
    if (isExecutionControlError(scanError) || scanError.code === 'GAME_CHECKPOINT_SCAN_LIMIT') throw scanError;
    fail('GAME_CHECKPOINT_SCAN_UNAVAILABLE', 'The checkpoint directory scan did not finish.');
  }
  checkShared();
  const remaining = candidates.sort().filter(id => after === null || id > after);
  const selected = remaining.slice(0, limit);
  const items = [];
  for (const id of selected) {
    checkShared();
    const item = checkpointListItem(profile, id, context);
    checkShared();
    items.push(item);
  }
  checkShared();
  const hasMore = remaining.length > selected.length;
  return result({ items, directoryPresent: true, scannedNames, unsupportedNames,
    hasMore, nextAfter: hasMore ? selected.at(-1) : null });
}
