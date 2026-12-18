import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ShiftError, requireValue } from './errors.mjs';
import { loadProject } from './profile-composition.mjs';
import { checkPathIdentities, isWithin, noSymlinkPath } from './paths.mjs';
import { detailWriter } from './format.mjs';
import { runGameCommand } from './game.mjs';
import { createExecutionContext, requireExecutionBudget, awaitExecutionPhase, isExecutionControlError } from './execution-context.mjs';

// Adapted from earlier game tooling by AntonVeynshter (MIT).
// This is direct Shift delivery, with current project artifact-root checks;
// no MCP transport, publication route, native permission or visual acceptance
// is inferred from saving the returned bytes.
const MAX_OUTPUT_BYTES = 2048;
const MAX_IMAGE_BYTES = 24 * 1024 * 1024;
const MAX_PROFILE_BYTES = 65536;
const CODE = /^[A-Z][A-Z0-9_]{0,95}$/;
const EXTENSIONS = { 'image/png': ['.png'], 'image/jpeg': ['.jpg', '.jpeg'], 'image/webp': ['.webp'] };
const OPTIONS = new Set(['actor', 'argv', 'file', 'operationContext', 'outputFits']);
const plain = value => value !== null && typeof value === 'object' &&
  !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const encodedBytes = value => Buffer.byteLength(JSON.stringify(value) + '\n');
const pathKey = file => process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
const samePath = (left, right) => pathKey(left) === pathKey(right);
const sameState = (left, right, content = false) => (content
  ? ['dev', 'ino', 'mode', 'nlink', 'uid', 'size', 'mtimeNs', 'ctimeNs']
  : ['dev', 'ino', 'mode', 'nlink', 'uid']).every(key => left[key] === right[key]);
const safeCode = (error, fallback = 'GAME_IMAGE_OUTPUT_FAILED') =>
  typeof error?.code === 'string' && CODE.test(error.code) ? error.code : fallback;

function readPhase(operationContext, read) {
  requireExecutionBudget(operationContext);
  const value = read();
  requireExecutionBudget(operationContext);
  return value;
}

function loadCurrent(project, operationContext) {
  const runtime = { operationContext };
  const read = invoke => readPhase(operationContext, invoke);
  const givenRoot = typeof project === 'string' ? project : project?.root;
  requireValue(typeof givenRoot === 'string' && givenRoot.length > 0,
    'GAME_PROJECT_REQUIRED', 'Select a project for image output.');
  const root = read(() => fs.realpathSync.native(path.resolve(givenRoot)));
  const file = path.join(root, '.nomera-shift', 'profile.json');
  const identities = noSymlinkPath(root, file, {}, runtime);
  let recorded;
  const readBytes = () => {
    checkPathIdentities(identities, { operationContext });
    const named = read(() => fs.lstatSync(file, { bigint: true }));
    requireValue(named.isFile() && named.size > 0n && named.size <= BigInt(MAX_PROFILE_BYTES),
      'GAME_PROFILE_INVALID', 'The project profile must be a bounded regular file.');
    if (recorded) requireValue(sameState(recorded, named, true),
      'GAME_PROFILE_CHANGED', 'The project profile changed during image delivery.');
    requireExecutionBudget(operationContext);
    const descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    let primary, failed = false;
    try {
      requireExecutionBudget(operationContext);
      requireValue(sameState(named, read(() => fs.fstatSync(descriptor, { bigint: true })), true),
        'GAME_PROFILE_CHANGED', 'The project profile changed while opening it.');
      const bytes = Buffer.alloc(Number(named.size));
      let offset = 0;
      while (offset < bytes.length) {
        const count = read(() => fs.readSync(descriptor, bytes, offset, bytes.length - offset, offset));
        if (!count) break;
        offset += count;
      }
      requireValue(offset === bytes.length &&
        sameState(named, read(() => fs.fstatSync(descriptor, { bigint: true })), true) &&
        sameState(named, read(() => fs.lstatSync(file, { bigint: true })), true),
      'GAME_PROFILE_CHANGED', 'The project profile changed while reading it.');
      checkPathIdentities(identities, { operationContext });
      recorded ??= named;
      return bytes;
    } catch (error) { failed = true; primary = error; throw error; }
    finally {
      try { fs.closeSync(descriptor); }
      catch (error) {
        if (!failed) throw error;
        // Cleanup must not replace the already observed deadline/read failure.
        try { primary.cleanupErrors = [...(primary.cleanupErrors ?? []),
          { phase: 'close', code: safeCode(error, 'IO_ERROR') }]; } catch { /* Keep the primary error. */ }
      }
    }
  };
  const expected = sha(readBytes());
  const check = () => {
    try {
      requireValue(sha(readBytes()) === expected,
        'GAME_PROFILE_CHANGED', 'The project profile changed during image delivery.');
    } catch (error) {
      if (isExecutionControlError(error)) throw error;
      requireValue(false, 'GAME_PROFILE_CHANGED', 'The current image-output policy could not be verified.');
    }
  };
  const profile = loadProject(root, { capability: 'game' }, runtime);
  check();
  if (typeof project === 'object') requireValue(project.projectId === profile.projectId,
    'GAME_PROJECT_CHANGED', 'The project identity changed before this request.');
  return { profile, check };
}

function validateFile(file) {
  requireValue(typeof file === 'string' && path.isAbsolute(file) && path.resolve(file) === file &&
    file !== path.parse(file).root && !/^[/\\]{2}/.test(file) && Buffer.byteLength(file) <= 2048 &&
    !/\p{Cc}/u.test(file) && !file.split(/[/\\]+/).includes('..') &&
    !file.slice(path.parse(file).root.length).includes(':') &&
    Buffer.from(file, 'utf8').toString('utf8') === file &&
    Object.values(EXTENSIONS).flat().includes(path.extname(file).toLowerCase()),
  'GAME_IMAGE_OUTPUT_ARGUMENTS_INVALID', 'Use an absolute normalized new PNG, JPEG or WebP filename.');
}

async function outputParent(parent, expected, operationContext) {
  const status = await awaitExecutionPhase(() => fsp.lstat(parent, { bigint: true }), operationContext);
  requireValue(status.isDirectory() && !status.isSymbolicLink() &&
    samePath(await awaitExecutionPhase(() => fsp.realpath(parent), operationContext), parent) &&
    (typeof process.getuid !== 'function' || status.uid === BigInt(process.getuid())) &&
    (!expected || ['dev', 'ino', 'mode', 'uid'].every(key => status[key] === expected[key])),
  'GAME_IMAGE_OUTPUT_PARENT_CHANGED', 'Image output requires an unchanged real parent directory owned by this user.');
  return status;
}

async function outputAbsent(file, operationContext) {
  try { await awaitExecutionPhase(() => fsp.lstat(file), operationContext); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    requireExecutionBudget(operationContext);
    return;
  }
  requireValue(false, 'GAME_IMAGE_OUTPUT_EXISTS', 'The image output already exists.');
}

async function prepareTarget(current, file, operationContext) {
  const roots = current.profile.resolvedArtifactRoots
    .filter(root => isWithin(root.declared, file))
    .sort((left, right) => right.declared.length - left.declared.length);
  requireValue(roots.length > 0, 'GAME_IMAGE_OUTPUT_OUTSIDE_ROOTS',
    'The output must remain inside a current project artifact root.');
  const root = roots[0], parent = path.dirname(file);
  requireValue(!samePath(root.declared, file) && isWithin(root.declared, parent),
    'GAME_IMAGE_OUTPUT_OUTSIDE_ROOTS', 'Select a new file within the artifact root.');
  // Check ancestors as well as the declared root: loadProject canonicalizes
  // roots, but a new output must not follow any symlink or junction.
  const identities = noSymlinkPath(path.parse(parent).root, parent, {}, { operationContext });
  const parentState = await outputParent(parent, undefined, operationContext);
  const real = await awaitExecutionPhase(() => fsp.realpath(parent), operationContext);
  requireValue(isWithin(root.real, real), 'GAME_IMAGE_OUTPUT_OUTSIDE_ROOTS',
    'The output parent resolves outside the current artifact root.');
  const check = async () => {
    current.check();
    checkPathIdentities(identities, { operationContext });
    await outputParent(parent, parentState, operationContext);
    const now = await awaitExecutionPhase(() => fsp.realpath(parent), operationContext);
    requireValue(samePath(now, real) && isWithin(root.real, now),
      'GAME_IMAGE_OUTPUT_PARENT_CHANGED', 'The image output parent changed.');
    checkPathIdentities(identities, { operationContext });
    current.check();
  };
  await check();
  await outputAbsent(file, operationContext);
  return { parent, check };
}

function imageSummary(item) {
  requireValue(plain(item) && Object.hasOwn(EXTENSIONS, item.mimeType) && typeof item.data === 'string' &&
    item.data.length <= Math.ceil(MAX_IMAGE_BYTES / 3) * 4,
  'GAME_IMAGE_OUTPUT_IMAGE_INVALID', 'The returned image is unsupported or oversized.');
  const bytes = Buffer.from(item.data, 'base64');
  requireValue(bytes.length > 0 && bytes.length <= MAX_IMAGE_BYTES && bytes.toString('base64') === item.data,
    'GAME_IMAGE_OUTPUT_IMAGE_INVALID', 'The returned image is not bounded canonical base64.');
  const valid = item.mimeType === 'image/png'
    ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    : item.mimeType === 'image/jpeg'
      ? bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
      : bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  requireValue(valid, 'GAME_IMAGE_OUTPUT_IMAGE_INVALID', 'The received bytes do not match their declared image type.');
  return { mimeType: item.mimeType, bytes: bytes.length, sha256: sha(bytes) };
}

/**
 * Save one returned capture/observe image in the current project's artifact roots.
 * Actor, argv and file are operation data; operationContext and outputFits are
 * trusted caller ports. outputFits reserves the complete transport receipt
 * before dispatch, without changing the native 2048-byte receipt limit.
 * providerCalled means entry into execute, not confirmed native dispatch.
 * providerResponseReceived is null after an entered/unknown provider call throws:
 * core validation can fail after a raw provider response has already arrived.
 */
export async function runGameImageOutput(project, operation, input = {}, options = {}) {
  let actor, argv, file, current, target, operationContext, outputFits;
  const fits = receipt => encodedBytes(receipt) <= MAX_OUTPUT_BYTES &&
    (typeof outputFits !== 'function' || outputFits(receipt) === true);
  let admitted = false, requestAttempted = false, providerCalled = false, providerResponseReceived = false;
  let providerExitCode = null, operationOutcome = null, detail = null, metadata;
  let projectId = null, provider = null, completed;
  const diagnostics = {};
  const selectedOperation = ['capture', 'observe'].includes(operation) ? operation : null;
  const base = () => ({
    kind: 'game-image-output', projectId, operation: selectedOperation, provider,
    requestAttempted, providerCalled, providerResponseReceived, providerExitCode, operationOutcome, detail,
  });
  const finish = (state, error) => {
    const receipt = {
      ok: state === 'SAVED' && providerExitCode === 0, ...base(),
      artifact: { state, ...(admitted ? { path: file } : {}), readbackVerified: state === 'SAVED' },
      ...(metadata ? { image: metadata } : {}), ...(error ? { error } : {}), ...diagnostics,
      visualAcceptance: false, retryOperation: false,
    };
    // Admitted paths reserve the full possible envelope before the game call.
    requireValue(fits(receipt), 'GAME_IMAGE_OUTPUT_LIMIT',
      'The image receipt exceeded its admitted byte budget.');
    return { receipt, ...(completed ? { value: completed.value } : {}),
      content: completed?.content ?? [], exitCode: receipt.ok ? 0 : providerExitCode || 1 };
  };
  const failure = (stage, error, wrapper) => ({
    stage, code: wrapper ?? safeCode(error),
    ...(wrapper ? { cause: safeCode(error) } : {}),
  });

  try {
    requireValue(plain(options) && Reflect.ownKeys(options).every(key => typeof key === 'string' && OPTIONS.has(key)),
      'GAME_IMAGE_OUTPUT_ARGUMENTS_INVALID', 'Use only actor, argv, file and trusted image-output control options.');
    ({ actor, argv, file, outputFits } = options);
    requireValue(outputFits === undefined || typeof outputFits === 'function',
      'GAME_IMAGE_OUTPUT_ARGUMENTS_INVALID', 'The image receipt admission port must be a function.');
    operationContext = createExecutionContext({ operationContext: options.operationContext });
    requireExecutionBudget(operationContext);
    requireValue(selectedOperation !== null, 'GAME_IMAGE_OUTPUT_ARGUMENTS_INVALID',
      'Image output is available only for capture and observe.');
    validateFile(file);
    current = loadCurrent(project, operationContext);
    projectId = current.profile.projectId;
    provider = ['module', 'toolbox'].includes(current.profile.game?.adapter) ? current.profile.game.adapter : null;
    const largest = {
      ok: false, ...base(), requestAttempted: false, providerCalled: false, providerResponseReceived: false,
      providerExitCode: null, operationOutcome: 'unavailable',
      detail: 'details:ffffffff-ffff-ffff-ffff-ffffffffffff',
      artifact: { state: 'NOT_SAVED', path: file, readbackVerified: false },
      image: { mimeType: 'image/jpeg', bytes: MAX_IMAGE_BYTES, sha256: 'f'.repeat(64) },
      error: { stage: 'precheck', code: 'X'.repeat(96), cause: 'X'.repeat(96) },
      phase: 'post-observation', dispatchResultReceived: false, originalCode: 'X'.repeat(96),
      visualAcceptance: false, retryOperation: false,
    };
    requireValue(fits(largest), 'GAME_IMAGE_OUTPUT_LIMIT',
      'The complete image receipt would exceed its output budget. No game call was made.');
    target = await prepareTarget(current, file, operationContext);
    await target.check();
    await outputAbsent(file, operationContext);
    current.check();
    admitted = true;
  } catch (error) { return finish('NOT_SAVED', failure('precheck', error)); }

  requestAttempted = true;
  providerCalled = null;
  providerResponseReceived = null;
  try {
    completed = await runGameCommand(current.profile, operation, input, { actor, argv, operationContext });
    providerCalled = true;
    providerResponseReceived = true;
    providerExitCode = completed.exitCode;
  } catch (error) {
    if (error instanceof ShiftError && plain(error.details)) {
      providerCalled = typeof error.details.providerCalled === 'boolean' ? error.details.providerCalled : null;
      providerResponseReceived = providerCalled === false ? false : null;
      if (['unknown', 'unavailable'].includes(error.details.operationOutcome)) operationOutcome = error.details.operationOutcome;
      if (['dispatch', 'post-observation'].includes(error.details.phase)) diagnostics.phase = error.details.phase;
      if (typeof error.details.dispatchResultReceived === 'boolean') diagnostics.dispatchResultReceived = error.details.dispatchResultReceived;
      if (typeof error.details.originalCode === 'string' && CODE.test(error.details.originalCode)) diagnostics.originalCode = error.details.originalCode;
    }
    return finish('NOT_SAVED', failure('request', error));
  }

  try { await target.check(); }
  catch (error) { return finish('NOT_SAVED', failure('policy', error)); }
  try {
    // Always retain the full original value, including short/error results.
    // Image bytes remain in completed.content and are never copied here.
    detail = detailWriter(current.profile, { operationContext })(completed.value);
  } catch (error) {
    return finish('NOT_SAVED', failure('details', error, 'GAME_IMAGE_OUTPUT_DETAILS_FAILED'));
  }
  try { await target.check(); }
  catch (error) { return finish('NOT_SAVED', failure('policy', error)); }
  if (providerExitCode !== 0) return finish('NOT_SAVED',
    { stage: 'provider', code: 'GAME_IMAGE_OUTPUT_PROVIDER_ERROR' });

  let bytes;
  try {
    const images = completed.content.filter(item => item?.type === 'image');
    requireValue(images.length === 1, 'GAME_IMAGE_OUTPUT_IMAGE_COUNT', 'Image output requires exactly one returned image.');
    metadata = imageSummary(images[0]);
    requireValue(EXTENSIONS[metadata.mimeType].includes(path.extname(file).toLowerCase()),
      'GAME_IMAGE_OUTPUT_EXTENSION_MISMATCH', 'The output extension does not match the returned image.');
    bytes = Buffer.from(images[0].data, 'base64');
  } catch (error) { return finish('NOT_SAVED', failure('image', error)); }

  let handle, created = false;
  try {
    await target.check();
    requireExecutionBudget(operationContext);
    handle = await fsp.open(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR |
      (fs.constants.O_NOFOLLOW || 0), 0o600);
    created = true;
    requireExecutionBudget(operationContext);
    const opened = await awaitExecutionPhase(() => handle.stat({ bigint: true }), operationContext);
    requireValue(opened.isFile() && opened.nlink === 1n && opened.size === 0n &&
      (process.platform === 'win32' || (opened.mode & 0o777n) === 0o600n),
    'GAME_IMAGE_OUTPUT_FILE_CHANGED', 'The exclusive output has unexpected metadata.');
    await target.check();
    requireValue(sameState(opened, await awaitExecutionPhase(() => fsp.lstat(file, { bigint: true }), operationContext), true) &&
      samePath(await awaitExecutionPhase(() => fsp.realpath(file), operationContext), file),
    'GAME_IMAGE_OUTPUT_FILE_CHANGED', 'The exclusive output name advanced.');
    await awaitExecutionPhase(() => handle.writeFile(bytes), operationContext);
    await awaitExecutionPhase(() => handle.sync(), operationContext);
    const before = await awaitExecutionPhase(() => handle.stat({ bigint: true }), operationContext);
    requireValue(sameState(opened, before) && before.size === BigInt(bytes.length),
      'GAME_IMAGE_OUTPUT_FILE_CHANGED', 'The output advanced while writing.');
    const readback = Buffer.alloc(bytes.length + 1);
    let count = 0;
    while (count < readback.length) {
      const next = await awaitExecutionPhase(() => handle.read(readback, count, readback.length - count, count), operationContext);
      if (!next.bytesRead) break;
      count += next.bytesRead;
    }
    requireValue(count === bytes.length && readback.subarray(0, count).equals(bytes) &&
      sha(readback.subarray(0, count)) === metadata.sha256 &&
      sameState(before, await awaitExecutionPhase(() => handle.stat({ bigint: true }), operationContext), true) &&
      sameState(before, await awaitExecutionPhase(() => fsp.lstat(file, { bigint: true }), operationContext), true) &&
      samePath(await awaitExecutionPhase(() => fsp.realpath(file), operationContext), file),
    'GAME_IMAGE_OUTPUT_READBACK_FAILED', 'The output did not retain the exact received bytes.');
    await handle.close();
    handle = undefined;
    await target.check();
    requireValue(sameState(before, await awaitExecutionPhase(() => fsp.lstat(file, { bigint: true }), operationContext), true),
      'GAME_IMAGE_OUTPUT_FILE_CHANGED', 'The output name advanced after readback.');
    return finish('SAVED');
  } catch (error) {
    if (handle) try { await handle.close(); } catch { /* Preserve the partial file and original refusal. */ }
    return finish(created ? 'PARTIAL' : 'NOT_SAVED', failure('write', error, 'GAME_IMAGE_OUTPUT_WRITE_FAILED'));
  }
}
