import fs from 'node:fs';
import { createExecutionContext, requireExecutionBudget, isExecutionControlError } from './execution-context.mjs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ShiftError, fail, requireValue } from './errors.mjs';
import { checkPathIdentities, isWithin, noSymlinkPath } from './paths.mjs';
import { MAX_OUTPUT_BYTES } from './format.mjs';
import { configuredSourcePath as configuredPath, validateSourceReference as validateReference,
  privateSourceReason as privateReason, sensitiveSourceRule as sensitiveRule, resolveSourceDeniedPaths } from './source-policy.mjs';
export { SOURCE_READ_SECRET_RULE_IDS } from './source-policy.mjs';

const DEFAULT_MAX_FILE_BYTES = 1048576;
const MAX_FILE_BYTES = 16777216;
const PAGE_BYTES = 1024;
const POLICY_VERSION = 'source-read-v1';
const SHA256 = /^[a-fA-F0-9]{64}$/;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
const byteLength = value => Buffer.byteLength(value, 'utf8');
const sha = value => createHash('sha256').update(value).digest('hex');
const pathKey = value => process.platform === 'win32' ? value.toLowerCase() : value;
const samePath = (a, b) => pathKey(a) === pathKey(b);
const canonical = value => Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']'
  : value && typeof value === 'object' ? '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}'
    : JSON.stringify(value);
const equal = (a, b) => canonical(a) === canonical(b);

// Structural validation deliberately does not resolve or create paths. Merely
// loading a task profile does not make the optional source feature touch disk.
export function validateSourceReadProfile(profile, { required = false } = {}) {
  if (profile?.sourceRead === undefined) {
    requireValue(!required, 'SOURCE_READ_NOT_CONFIGURED', 'Configure explicit source-read roots or files in this project profile.');
    return null;
  }
  const config = profile.sourceRead;
  requireValue(config && typeof config === 'object' && !Array.isArray(config) &&
    Object.keys(config).every(key => ['roots', 'files', 'deniedPaths', 'maxFileBytes'].includes(key)),
  'SOURCE_READ_PROFILE_INVALID', 'The source-read profile contains an unsupported field or shape.');
  const roots = config.roots === undefined ? [] : config.roots;
  const files = config.files === undefined ? [] : config.files;
  requireValue(Array.isArray(roots) && roots.length <= 32 && roots.every(configuredPath) &&
    Array.isArray(files) && files.length <= 32 && files.every(configuredPath) &&
    roots.length + files.length >= 1 && roots.length + files.length <= 32,
  'SOURCE_READ_PROFILE_INVALID', 'Configure between one and 32 explicit directory or exact-file source grants.');
  requireValue(config.deniedPaths === undefined || (Array.isArray(config.deniedPaths) &&
    config.deniedPaths.length <= 128 && config.deniedPaths.every(configuredPath)),
  'SOURCE_READ_PROFILE_INVALID', 'Source-read denied paths must be a bounded array of paths.');
  const maxFileBytes = config.maxFileBytes === undefined ? DEFAULT_MAX_FILE_BYTES : config.maxFileBytes;
  requireValue(Number.isSafeInteger(maxFileBytes) && maxFileBytes >= 1 && maxFileBytes <= MAX_FILE_BYTES,
    'SOURCE_READ_PROFILE_INVALID', 'The source-read byte limit must be between one and 16777216.');
  return { roots: [...roots], files: [...files], deniedPaths: [...(config.deniedPaths || [])], maxFileBytes };
}

function observeSourcePhase(operationContext, invoke) {
  requireExecutionBudget(operationContext);
  const result = invoke();
  requireExecutionBudget(operationContext);
  return result;
}

function closeSourceResource(close, failed, failure) {
  try { close(); }
  catch (error) {
    if (!failed) throw error;
    // Mandatory cleanup remains possible after expiry and cannot replace the primary failure.
    try {
      if (failure instanceof Error) failure.cleanupErrors = [...(failure.cleanupErrors ?? []),
        { phase: 'close', code: error?.code ?? 'IO_ERROR' }];
    } catch { /* Preserve the original failure if its cleanup note cannot be added. */ }
  }
}

function fileIdentity(stat) {
  return { dev: String(stat.dev), ino: String(stat.ino), birthtimeNs: String(stat.birthtimeNs),
    size: String(stat.size), mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs), nlink: String(stat.nlink) };
}
function directoryIdentity(stat) {
  return { dev: String(stat.dev), ino: String(stat.ino), birthtimeNs: String(stat.birthtimeNs) };
}
function mapReadError(error, opened) {
  if (isExecutionControlError(error)) throw error;
  if (error instanceof ShiftError && error.code.startsWith('SOURCE_READ_')) throw error;
  if (error?.code === 'SYMLINK_PATH_REFUSED' || error?.code === 'ELOOP')
    fail('SOURCE_READ_SYMLINK_REFUSED', 'Symbolic links and junctions are not accepted for source reads.');
  if (error?.code === 'PATH_CHANGED_DURING_READ')
    fail('SOURCE_READ_CHANGED', 'The source path changed during the read.');
  if (error?.code === 'PATH_OUTSIDE_ROOT')
    fail('SOURCE_READ_OUTSIDE_ROOTS', 'The source path is outside the configured roots.');
  if (error?.code === 'ENOENT')
    fail(opened ? 'SOURCE_READ_CHANGED' : 'SOURCE_READ_NOT_FOUND',
      opened ? 'The source path changed during the read.' : 'The configured source path was not found.');
  if (error?.code === 'ENOTDIR' || error?.code === 'PATH_NOT_DIRECTORY')
    fail(opened ? 'SOURCE_READ_CHANGED' : 'SOURCE_READ_NOT_FILE',
      opened ? 'The source path changed during the read.' : 'The source path is not a regular file path.');
  fail('SOURCE_READ_IO_ERROR', 'The source read could not be completed. Check the existing filesystem permissions and configuration.');
}

function assertPermittedPath(candidate, deniedPaths) {
  const reason = privateReason(candidate);
  requireValue(!reason, 'SOURCE_READ_PATH_DENIED', 'This private or credential path is outside the source view.', { reason });
  requireValue(!deniedPaths.some(denied => isWithin(denied, candidate)),
    'SOURCE_READ_PATH_DENIED', 'This path is excluded by the source-read profile.', { reason: 'configured-deny' });
}
function readConfinedBytes(profile, config, reference, operationContext) {
  let opened = false;
  try {
    requireValue(configuredPath(profile?.root) && typeof profile.projectId === 'string' && PROJECT_ID.test(profile.projectId),
      'SOURCE_READ_PROFILE_INVALID', 'The source reader requires an explicit valid project.');
    const projectRoot = path.resolve(profile.root);
    const candidate = path.resolve(projectRoot, reference);
    const deniedPaths = resolveSourceDeniedPaths(projectRoot, config.deniedPaths, { operationContext });
    assertPermittedPath(candidate, deniedPaths);
    // Exact-file grants admit only their resolved lexical pathname. Do not
    // resolve unrelated files or infer permission from their parent directory.
    const fileGrant = config.files.map(value => path.resolve(projectRoot, value))
      .find(file => samePath(file, candidate));
    const roots = config.roots.map(value => path.resolve(projectRoot, value))
      .filter(root => isWithin(root, candidate)).sort((a, b) => b.length - a.length || a.localeCompare(b));
    requireValue(fileGrant !== undefined || roots.length > 0,
      'SOURCE_READ_OUTSIDE_ROOTS', 'The source path is outside the configured roots.');
    // Only after positive admission may a file's parent anchor the existing
    // metadata/identity checks. It is not a directory authorization root.
    const root = fileGrant === undefined ? roots[0] : path.dirname(fileGrant);
    // Check ancestors as well as root-to-file components. A configured root
    // inside a junction is not an implicit authorization to follow it.
    const ancestorIdentities = noSymlinkPath(path.parse(root).root, root, {}, { operationContext });
    const rootStat = observeSourcePhase(operationContext, () => fs.lstatSync(root, { bigint: true }));
    requireValue(rootStat.isDirectory(),
      fileGrant === undefined ? 'SOURCE_READ_PROFILE_INVALID' : 'SOURCE_READ_NOT_FILE',
      fileGrant === undefined ? 'Each configured source root must be a plain directory.' : 'The source must have a plain directory parent.');
    const realRoot = observeSourcePhase(operationContext, () => fs.realpathSync.native(root));
    const identities = noSymlinkPath(root, candidate, {}, { operationContext });
    const realPath = observeSourcePhase(operationContext, () => fs.realpathSync.native(candidate));
    requireValue(isWithin(realRoot, realPath), 'SOURCE_READ_OUTSIDE_ROOTS', 'The source resolves outside its configured root.');
    assertPermittedPath(realPath, deniedPaths);
    const namedBefore = observeSourcePhase(operationContext, () => fs.lstatSync(candidate, { bigint: true }));
    requireValue(namedBefore.isFile(), 'SOURCE_READ_NOT_FILE', 'The source must be a regular file.');
    requireValue(namedBefore.size <= BigInt(config.maxFileBytes), 'SOURCE_READ_TOO_LARGE', 'The source exceeds its configured byte limit.');
    requireExecutionBudget(operationContext);
    const descriptor = fs.openSync(candidate, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    opened = true;
    let failed = false, failure;
    try {
      requireExecutionBudget(operationContext);
      const before = observeSourcePhase(operationContext, () => fs.fstatSync(descriptor, { bigint: true }));
      requireValue(before.isFile(), 'SOURCE_READ_NOT_FILE', 'The source must be a regular file.');
      requireValue(before.size <= BigInt(config.maxFileBytes), 'SOURCE_READ_TOO_LARGE', 'The source exceeds its configured byte limit.');
      requireValue(equal(fileIdentity(before), fileIdentity(namedBefore)) &&
        samePath(observeSourcePhase(operationContext, () => fs.realpathSync.native(candidate)), realPath),
      'SOURCE_READ_CHANGED', 'The opened source no longer matches the checked file.');
      const buffer = Buffer.alloc(Number(before.size) + 1);
      let used = 0;
      while (used < buffer.length) {
        const count = observeSourcePhase(operationContext, () => fs.readSync(descriptor, buffer, used, buffer.length - used, used));
        if (!count) break;
        used += count;
      }
      requireValue(used <= config.maxFileBytes, 'SOURCE_READ_TOO_LARGE', 'The source exceeds its configured byte limit.');
      const after = observeSourcePhase(operationContext, () => fs.fstatSync(descriptor, { bigint: true }));
      requireValue(equal(fileIdentity(before), fileIdentity(after)) && BigInt(used) === after.size,
        'SOURCE_READ_CHANGED', 'The source changed while it was read.');
      checkPathIdentities(ancestorIdentities, { operationContext });
      checkPathIdentities(identities, { operationContext });
      const namedAfter = observeSourcePhase(operationContext, () => fs.lstatSync(candidate, { bigint: true }));
      const rootAfter = observeSourcePhase(operationContext, () => fs.lstatSync(root, { bigint: true }));
      requireValue(namedAfter.isFile() && !namedAfter.isSymbolicLink() &&
        equal(fileIdentity(after), fileIdentity(namedAfter)) &&
        rootAfter.isDirectory() && !rootAfter.isSymbolicLink() &&
        equal(directoryIdentity(rootStat), directoryIdentity(rootAfter)) &&
        samePath(observeSourcePhase(operationContext, () => fs.realpathSync.native(root)), realRoot) &&
        samePath(observeSourcePhase(operationContext, () => fs.realpathSync.native(candidate)), realPath),
      'SOURCE_READ_CHANGED', 'The named source or its root changed during the read.');
      const rootIdentity = { path: pathKey(realRoot), identity: directoryIdentity(rootAfter), ancestors: ancestorIdentities };
      if (fileGrant !== undefined) rootIdentity.grant = { kind: 'file', path: pathKey(fileGrant) };
      return { bytes: buffer.subarray(0, used), file: fileIdentity(after),
        root: rootIdentity, path: pathKey(realPath), projectRoot: pathKey(projectRoot) };
    } catch (error) { failed = true; failure = error; throw error; }
    finally { closeSourceResource(() => fs.closeSync(descriptor), failed, failure); }
  } catch (error) { mapReadError(error, opened); }
}

function sourceLineOffset(bytes, line, operationContext) {
  // Line one is the existing completed byte projection; it needs no scan.
  if (line === 1) return 0;
  requireExecutionBudget(operationContext);
  let offset = 0;
  for (let current = 1; current < line; current += 1) {
    if (current % 1024 === 0) requireExecutionBudget(operationContext);
    const separator = bytes.indexOf(0x0a, offset);
    requireValue(separator !== -1, 'SOURCE_READ_LINE_OUT_OF_RANGE',
      'The requested source line is outside the file.');
    offset = separator + 1;
  }
  requireExecutionBudget(operationContext);
  return offset;
}

function pageResult(profile, data, digest, snapshot, offset) {
  requireValue(offset <= data.bytes.length && (offset === data.bytes.length || (data.bytes[offset] & 0xc0) !== 0x80),
    'SOURCE_READ_OFFSET_INVALID', 'The source offset must be within the file at a UTF-8 character boundary.');
  let budget = Math.min(PAGE_BYTES, data.bytes.length - offset);
  for (;;) {
    let end = offset + budget;
    while (end > offset && end < data.bytes.length && (data.bytes[end] & 0xc0) === 0x80) end -= 1;
    const result = { ok: true, kind: 'source-page', projectId: profile.projectId, offset,
      nextOffset: end < data.bytes.length ? end : null, totalBytes: data.bytes.length,
      sha256: digest, snapshot,
      chunk: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data.bytes.subarray(offset, end)) };
    if (byteLength(JSON.stringify(result) + '\n') <= MAX_OUTPUT_BYTES && (end > offset || offset === data.bytes.length)) return result;
    requireValue(budget > 0, 'SOURCE_READ_OUTPUT_TOO_LARGE', 'The source-page metadata exceeds its output budget.');
    budget = Math.floor(budget * 0.75);
  }
}

function validatedSourceFile(profile, config, reference, expectedSha256, operationContext) {
  const data = readConfinedBytes(profile, config, reference, operationContext);
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data.bytes); }
  catch { fail('SOURCE_READ_INVALID_UTF8', 'The source is not valid UTF-8 text.'); }
  requireValue(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text),
    'SOURCE_READ_BINARY_REFUSED', 'Binary or unsupported control bytes are outside the source-text view.');
  const rule = sensitiveRule(text);
  requireValue(!rule, 'SOURCE_READ_CREDENTIAL_CONTENT', 'A recognized credential value is protected; no source body was returned.', { rule });
  const digest = sha(data.bytes);
  requireValue(expectedSha256 === undefined || expectedSha256.toLowerCase() === digest,
    'SOURCE_READ_SHA256_MISMATCH', 'The source does not match the requested checksum.');
  const snapshot = sha(canonical({ projectId: profile.projectId, projectRoot: data.projectRoot,
    root: data.root, path: data.path, file: data.file, sha256: digest,
    policy: { version: POLICY_VERSION, config: profile.sourceRead } }));
  return { bytes: data.bytes, sha256: digest, snapshot };
}

// Guarded whole-file primitive for source operations. No handle or private
// filesystem identity escapes; content is returned only after every existing
// read, UTF-8, control-byte, credential and integrity check completes. The native
// snapshot is constructed exactly as for the paged reader.
export function readValidatedSourceFile(profile, options = {}, runtime = {}) {
  const operationContext = createExecutionContext(runtime);
  const config = validateSourceReadProfile(profile, { required: true });
  requireValue(options && typeof options === 'object' && !Array.isArray(options) &&
    Object.keys(options).every(key => ['path', 'sha256'].includes(key)),
  'SOURCE_READ_INPUT_INVALID', 'Validated source reads accept a path and optional SHA-256.');
  const { path: reference, sha256: expectedSha256 } = options;
  validateReference(reference);
  requireValue(expectedSha256 === undefined || (typeof expectedSha256 === 'string' && SHA256.test(expectedSha256)),
    'SOURCE_READ_INPUT_INVALID', 'An expected source checksum must be a complete SHA-256.');
  return validatedSourceFile(profile, config, reference, expectedSha256, operationContext);
}

// Read-only: no task store, native helper, detail spill or source cache. The
// configured local filesystem owner remains trusted; snapshot hashes provide
// consistency checks, not caller authentication or hostile-writer isolation.
export function readSourcePage(profile, options = {}, runtime = {}) {
  const operationContext = createExecutionContext(runtime);
  const config = validateSourceReadProfile(profile, { required: true });
  requireValue(options && typeof options === 'object' && !Array.isArray(options) &&
    Object.keys(options).every(key => ['path', 'offset', 'line', 'snapshot', 'sha256'].includes(key)),
  'SOURCE_READ_INPUT_INVALID', 'Source read accepts a path, offset, snapshot and optional SHA-256.');
  const { path: reference, offset = 0, line, snapshot: expectedSnapshot, sha256: expectedSha256 } = options;
  validateReference(reference);
  const hasLine = Object.hasOwn(options, 'line');
  requireValue(!hasLine || !Object.hasOwn(options, 'offset'), 'SOURCE_READ_INPUT_INVALID',
    'Choose a source byte offset or a source line number.');
  if (hasLine) {
    requireValue(Number.isSafeInteger(line) && line >= 1, 'SOURCE_READ_LINE_INVALID',
      'The source line must be a positive safe integer.');
  } else {
    requireValue(Number.isSafeInteger(offset) && offset >= 0, 'SOURCE_READ_OFFSET_INVALID', 'The source offset must be a nonnegative safe integer.');
  }
  requireValue(expectedSnapshot === undefined || (typeof expectedSnapshot === 'string' && SHA256.test(expectedSnapshot)),
    'SOURCE_READ_INPUT_INVALID', 'A source snapshot must be a complete SHA-256 token.');
  requireValue(expectedSha256 === undefined || (typeof expectedSha256 === 'string' && SHA256.test(expectedSha256)),
    'SOURCE_READ_INPUT_INVALID', 'An expected source checksum must be a complete SHA-256.');
  requireValue(hasLine || offset === 0 || expectedSnapshot !== undefined, 'SOURCE_READ_SNAPSHOT_REQUIRED', 'Continue with the snapshot returned by the first source page.');
  const data = validatedSourceFile(profile, config, reference, expectedSha256, operationContext);
  const digest = data.sha256;
  const snapshot = data.snapshot;
  requireValue(expectedSnapshot === undefined || expectedSnapshot.toLowerCase() === snapshot,
    'SOURCE_READ_SNAPSHOT_MISMATCH', 'The source or its access policy changed; restart from the first page.');
  // A line is an initial seek; later pages use the returned byte continuation.
  const selectedOffset = hasLine ? sourceLineOffset(data.bytes, line, operationContext) : offset;
  return pageResult(profile, data, digest, snapshot, selectedOffset);
}
