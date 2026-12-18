import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { fail, requireValue } from './errors.mjs';
import { prettyJson } from './canonical-json.mjs';
import { createExecutionContext, requireExecutionBudget } from './execution-context.mjs';

const contentIdentityKeys = ['dev', 'ino', 'size', 'mtimeNs'];
const identityKeys = [...contentIdentityKeys, 'ctimeNs'];
// Removing a publisher's temporary hard link changes ctime, not the retained bytes.
const sameIdentity = (left, right) => contentIdentityKeys.every(key => left[key] === right[key]);
const identity = stat => Object.fromEntries(identityKeys.map(key => [key, String(stat[key])]));
const contextFor = (options, runtime) => createExecutionContext(runtime === undefined ? options : runtime);
const errorInfo = (error, phase, file) => ({ phase, ...(file === undefined ? {} : { file }),
  code: error?.code ?? 'IO_ERROR', message: error?.message ?? String(error) });

function observe(context, invoke) {
  requireExecutionBudget(context);
  const result = invoke();
  requireExecutionBudget(context);
  return result;
}

function addCleanup(error, cleanup) {
  // Cleanup/reporting must not replace a failure already known to the caller.
  try { if (error instanceof Error) error.cleanupErrors = [...(error.cleanupErrors ?? []), cleanup]; }
  catch { /* The original error remains the result even if it cannot be annotated. */ }
}

function withDescriptor(file, flags, context, invoke, opened = () => {}) {
  requireExecutionBudget(context);
  const descriptor = fs.openSync(file, flags, 0o600);
  let result, failure, failed = false;
  try {
    opened();
    requireExecutionBudget(context);
    result = invoke(descriptor);
  } catch (error) { failed = true; failure = error; }
  finally {
    try { fs.closeSync(descriptor); }
    catch (error) {
      if (failed) addCleanup(failure, errorInfo(error, 'close', file));
      else {
        failed = true;
        failure = error;
        // The completed file phase remains known despite a later close failure.
        if (error instanceof Error) error.result = result;
      }
    }
  }
  if (failed) throw failure;
  try { requireExecutionBudget(context); }
  catch (error) {
    // Keep the completed file phase available without accepting expired work.
    if (error instanceof Error) error.result = result;
    throw error;
  }
  return result;
}

export function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

export function noSymlinkPath(root, candidate, { finalMayBeMissing = false, allowMissingTail = false, ...options } = {}, runtime) {
  const context = contextFor(options, runtime);
  root = path.resolve(root);
  candidate = path.resolve(candidate);
  requireValue(isWithin(root, candidate), 'PATH_OUTSIDE_ROOT', 'The path is outside its configured root.');
  const components = [root];
  let current = root;
  for (const component of path.relative(root, candidate).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    components.push(current);
  }
  const identities = [];
  for (let index = 0; index < components.length; index += 1) {
    let stat;
    try { stat = observe(context, () => fs.lstatSync(components[index], { bigint: true })); }
    catch (error) {
      if (error.code === 'ENOENT' && index > 0 &&
        (allowMissingTail || (finalMayBeMissing && index === components.length - 1))) break;
      throw error;
    }
    requireValue(!stat.isSymbolicLink(), 'SYMLINK_PATH_REFUSED', 'Symbolic links and junctions are not accepted in this path.');
    if (index < components.length - 1) requireValue(stat.isDirectory(), 'PATH_NOT_DIRECTORY', 'A path component is not a directory.');
    identities.push({ path: components[index], dev: String(stat.dev), ino: String(stat.ino) });
  }
  return identities;
}

export function checkPathIdentities(identities, runtime = {}) {
  const context = createExecutionContext(runtime);
  verifyIdentities(identities, read => observe(context, read));
}

// Only for releasing resources already owned by a failed operation. Cleanup
// must verify the same chain even if the operation has no budget left.
export function checkCleanupPathIdentities(identities) {
  verifyIdentities(identities, read => read());
}

function verifyIdentities(identities, inspect) {
  for (const entry of identities) {
    const stat = inspect(() => fs.lstatSync(entry.path, { bigint: true }));
    requireValue(!stat.isSymbolicLink() && String(stat.dev) === entry.dev && String(stat.ino) === entry.ino,
      'PATH_CHANGED_DURING_READ', 'A path component changed during verification.');
  }
}

function readJson(file, options = {}, snapshot = false, runtime) {
  const { maxBytes = 1024 * 1024, root = path.dirname(file) } = options;
  requireValue(Number.isSafeInteger(maxBytes) && maxBytes >= 0,
    'JSON_FILE_INVALID', 'The JSON file is not a bounded regular file.');
  const context = contextFor(options, runtime);
  const identities = noSymlinkPath(root, file, {}, { operationContext: context });
  const named = observe(context, () => fs.lstatSync(file, { bigint: true }));
  requireValue(named.isFile() && named.size <= BigInt(maxBytes),
    'JSON_FILE_INVALID', 'The JSON file is not a bounded regular file.');
  return withDescriptor(file, 'r', context, descriptor => {
    const before = observe(context, () => fs.fstatSync(descriptor, { bigint: true }));
    requireValue(before.isFile() && sameIdentity(before, named), 'JSON_FILE_CHANGED', 'The JSON file changed before reading.');
    // One extra byte distinguishes ordinary growth from the admitted snapshot.
    const buffer = Buffer.allocUnsafe(Number(before.size) + 1);
    let used = 0;
    while (used < buffer.length) {
      const count = observe(context, () => fs.readSync(descriptor, buffer, used, Math.min(65536, buffer.length - used), null));
      if (count === 0) break;
      used += count;
    }
    const after = observe(context, () => fs.fstatSync(descriptor, { bigint: true }));
    const namedAfter = observe(context, () => fs.lstatSync(file, { bigint: true }));
    requireValue(BigInt(used) === before.size && sameIdentity(before, after) && sameIdentity(before, namedAfter),
      'JSON_FILE_CHANGED', 'The JSON file changed while reading.');
    checkPathIdentities(identities, { operationContext: context });
    const bytes = buffer.subarray(0, used);
    let text, value;
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch (error) {
      if (error instanceof TypeError) fail('JSON_INVALID_UTF8', 'The JSON file is not valid UTF-8.');
      throw error;
    }
    try { value = JSON.parse(text); }
    catch (error) {
      if (error instanceof SyntaxError) fail('JSON_INVALID', 'The JSON file is malformed.');
      throw error;
    }
    if (!snapshot) return value;
    return { value, bytes: used, sha256: createHash('sha256').update(bytes).digest('hex'), identity: identity(before) };
  });
}

export function readJsonFile(file, options = {}, runtime) {
  return readJson(file, options, false, runtime);
}

export function readJsonSnapshot(file, options = {}, runtime) {
  return readJson(file, options, true, runtime);
}

export function ensurePrivateDirectory(root, relative, options = {}) {
  const context = createExecutionContext(options);
  const target = path.resolve(root, relative);
  requireValue(isWithin(root, target), 'PATH_OUTSIDE_ROOT', 'The private directory escapes its root.');
  noSymlinkPath(root, root, {}, { operationContext: context });
  let current = root;
  for (const component of path.relative(root, target).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    try { observe(context, () => fs.mkdirSync(current, { mode: 0o700 })); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stat = observe(context, () => fs.lstatSync(current));
    requireValue(stat.isDirectory() && !stat.isSymbolicLink(), 'SYMLINK_PATH_REFUSED', 'A private directory is not a plain directory.');
  }
  return target;
}

function writeComplete(file, bytes, context, opened) {
  withDescriptor(file, 'wx', context, descriptor => {
    let offset = 0;
    while (offset < bytes.length) {
      const count = observe(context, () => fs.writeSync(descriptor, bytes, offset, bytes.length - offset));
      requireValue(Number.isInteger(count) && count > 0, 'FILE_WRITE_INCOMPLETE', 'The file write made no progress.');
      offset += count;
    }
    observe(context, () => fs.fsyncSync(descriptor));
  }, opened);
}

// Both public encoders use the same completed-write/reservation/rename lifecycle.
function publishBytes(file, bytes, { root, immutable, onStaged }, context) {
  requireExecutionBudget(context);
  file = path.resolve(file);
  noSymlinkPath(root, file, { finalMayBeMissing: true }, { operationContext: context });
  const temporary = path.join(path.dirname(file), '.' + path.basename(file) + '.' + randomUUID() + '.tmp');
  const reservation = file + '.lock';
  let ownsTemporary = false, ownsReservation = false, published = false, attempted = false, failure, failed = false;
  const cleanupErrors = [];
  try {
    if (immutable) {
      const claim = Buffer.from(JSON.stringify({ pid: process.pid, temporary, createdAt: new Date().toISOString() }) + '\n');
      try { writeComplete(reservation, claim, context, () => { ownsReservation = true; }); }
      catch (error) {
        // Windows may deny an exclusive open while a competing name is being
        // removed. Only an actual collision observation permits EEXIST.
        if (!ownsReservation && (error?.code === 'EACCES' || error?.code === 'EPERM')) {
          let conflictPath;
          for (const target of [file, reservation]) {
            let observed = false;
            try { observe(context, () => fs.lstatSync(target)); observed = true; }
            catch { /* An absent, unreadable or expired observation proves no collision. */ }
            if (observed) { conflictPath = target; break; }
          }
          if (conflictPath) fail('EEXIST', 'The immutable destination is already reserved or published.',
            { file, conflictPath, originalCode: error.code });
        }
        throw error;
      }
      // The reservation covers both this check and the later rename.
      try {
        observe(context, () => fs.lstatSync(file));
        fail('EEXIST', 'The immutable record already exists.', { file });
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    writeComplete(temporary, bytes, context, () => { ownsTemporary = true; });
    requireExecutionBudget(context);
    if (onStaged) {
      onStaged(temporary);
      requireExecutionBudget(context);
    }
    attempted = true;
    fs.renameSync(temporary, file);
    published = true;
    ownsTemporary = false;
    requireExecutionBudget(context);
  } catch (error) { failed = true; failure = error; }
  finally {
    // Required cleanup remains allowed after expiry. Never remove a final file.
    for (const [owned, target] of [[ownsTemporary, temporary], [ownsReservation, reservation]]) {
      if (!owned) continue;
      try { fs.unlinkSync(target); }
      catch (error) { if (error.code !== 'ENOENT') cleanupErrors.push(errorInfo(error, 'unlink', target)); }
    }
  }
  if (published) {
    return { file, bytes: bytes.length, published: true,
      ...(failed ? { warning: errorInfo(failure, 'after-publication') } : {}),
      ...(cleanupErrors.length ? { cleanupErrors } : {}) };
  }
  if (failed) {
    try {
      if (failure instanceof Error) failure.details = { ...(failure.details ?? {}), file, published: false,
        effect: attempted ? 'unknown' : 'absent', publicationAttempted: attempted, cleanupErrors };
    } catch { /* Preserve the primary failure if reporting cannot be attached. */ }
    throw failure;
  }
  fail('FILE_PUBLICATION_INCOMPLETE', 'The JSON file was not published.', { file, cleanupErrors });
}

/** Strict bounded JSON publication for callers explicitly choosing the shared renderer. */
export function writeJsonFile(file, value, options = {}, runtime) {
  const { maxBytes = 1024 * 1024, root = path.dirname(file), immutable = false } = options;
  requireValue(Number.isSafeInteger(maxBytes) && maxBytes >= 1, 'JSON_FILE_INVALID', 'The JSON publication byte limit is invalid.');
  const context = contextFor(options, runtime);
  requireExecutionBudget(context);
  // Render before creating either a reservation or a temporary file.
  const bytes = Buffer.from(prettyJson(value, { maxBytes: maxBytes - 1 }) + '\n', 'utf8');
  requireValue(bytes.length <= maxBytes, 'JSON_FILE_INVALID', 'The JSON publication exceeds its byte limit.');
  return publishBytes(file, bytes, { root, immutable }, context);
}

/** Compatibility facade: native JSON.stringify semantics, exactly once per value. */
export function writeImmutableJson(directory, value, options = {}, runtime) {
  const { beforePublication } = options;
  requireValue(beforePublication === undefined || typeof beforePublication === 'function',
    'RUN_CONTEXT_INVALID', 'The pre-publication callback must be a function.');
  const prepared = prepareImmutableJson(directory, value, options, runtime);
  beforePublication?.({ id: prepared.id, file: prepared.file, bytes: prepared.bytes });
  return prepared.publish();
}

// Keep the original encoded bytes private. Retention can size a whole reply
// without executing user serialization twice or staging files before admission.
export function prepareImmutableJson(directory, value, options = {}, runtime) {
  const { id = randomUUID(), maxBytes } = options;
  requireValue(typeof id === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(id),
    'INVALID_RECORD_ID', 'Invalid private record ID.');
  requireValue(maxBytes === undefined || (Number.isSafeInteger(maxBytes) && maxBytes >= 1),
    'JSON_FILE_INVALID', 'The JSON publication byte limit is invalid.');
  const context = contextFor(options, runtime);
  requireExecutionBudget(context);
  // Existing detail callers retain omission/null/toJSON behavior and native
  // serialization errors. Only an explicitly supplied cap limits this legacy API.
  const serialized = JSON.stringify(value, null, 2);
  if (serialized === undefined) throw new TypeError('The value has no JSON representation.');
  const bytes = Buffer.from(serialized + '\n', 'utf8');
  requireValue(maxBytes === undefined || bytes.length <= maxBytes,
    'JSON_FILE_INVALID', 'The JSON publication exceeds its byte limit.');
  const file = path.join(directory, id + '.json');
  return { id, file, bytes: bytes.length, publish(onStaged) {
    const result = publishBytes(file, bytes, { root: directory, immutable: true, onStaged }, context);
    return { id, file, ...(result.warning ? { published: true, warning: result.warning } : {}),
      ...(result.cleanupErrors ? { published: true, cleanupErrors: result.cleanupErrors } : {}) };
  } };
}

/** Stream one bounded regular-file observation without retaining its body. */
export function hashFileSnapshot(file, options = {}, runtime) {
  const { root = path.dirname(file), maxBytes, bufferBytes = 65536, algorithm = 'sha256' } = options;
  requireValue(Number.isSafeInteger(maxBytes) && maxBytes >= 0 &&
    Number.isSafeInteger(bufferBytes) && bufferBytes >= 1 && bufferBytes <= 65536 && algorithm === 'sha256',
  'FILE_SNAPSHOT_INVALID', 'The file observation limits or algorithm are invalid.');
  const context = contextFor(options, runtime);
  const identities = noSymlinkPath(root, file, {}, { operationContext: context });
  const named = observe(context, () => fs.lstatSync(file, { bigint: true }));
  requireValue(named.isFile(), 'FILE_SNAPSHOT_INVALID', 'The observed path is not a regular file.');
  requireValue(named.size <= BigInt(maxBytes), 'FILE_SNAPSHOT_TOO_LARGE', 'The observed file exceeds its byte limit.');
  return withDescriptor(file, 'r', context, descriptor => {
    const before = observe(context, () => fs.fstatSync(descriptor, { bigint: true }));
    requireValue(before.isFile() && sameIdentity(before, named), 'FILE_SNAPSHOT_CHANGED', 'The file changed before observation.');
    const buffer = Buffer.allocUnsafe(bufferBytes), digest = createHash('sha256');
    let bytes = 0;
    while (BigInt(bytes) < before.size) {
      const count = observe(context, () => fs.readSync(descriptor, buffer, 0, Math.min(buffer.length, Number(before.size) - bytes), null));
      requireValue(count > 0, 'FILE_SNAPSHOT_CHANGED', 'The file ended before its observed size.');
      bytes += count;
      digest.update(buffer.subarray(0, count));
    }
    const after = observe(context, () => fs.fstatSync(descriptor, { bigint: true }));
    const namedAfter = observe(context, () => fs.lstatSync(file, { bigint: true }));
    requireValue(sameIdentity(before, after) && sameIdentity(before, namedAfter),
      'FILE_SNAPSHOT_CHANGED', 'The file changed during observation.');
    checkPathIdentities(identities, { operationContext: context });
    return { sha256: digest.digest('hex'), bytes, identity: identity(before) };
  });
}
