import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fail, requireValue } from './errors.mjs';
import { checkPathIdentities, noSymlinkPath, writeImmutableJson } from './paths.mjs';
import { MAX_OUTPUT_BYTES, shortenUtf8 } from './format.mjs';
import { createExecutionContext, requireExecutionBudget } from './execution-context.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID = /^om-([0-9a-f]{16})-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-([0-9a-f]{64})$/;
const REQUEST = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_RECORD_BYTES = 262144;
const MAX_SCAN_NAMES = 10000;
const MAX_SCAN_NAME_BYTES = 2 * 1024 * 1024;
const PAGE_BYTES = 384;
const length = value => Buffer.byteLength(value, 'utf8');
const sha = value => createHash('sha256').update(value).digest('hex');
const pathKey = value => process.platform === 'win32' ? value.toLowerCase() : value;
const samePath = (a, b) => pathKey(a) === pathKey(b);
const canonical = value => Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']'
  : value && typeof value === 'object' ? '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}'
    : JSON.stringify(value);
const equal = (a, b) => canonical(a) === canonical(b);

function text(value, field, maxBytes) {
  requireValue(typeof value === 'string' && value.trim().length > 0 && length(value) <= maxBytes,
    'OUTBOX_INPUT_INVALID', field + ' must be nonempty and fit its UTF-8 byte limit.');
  return value;
}
function actorOf(actor) {
  requireValue(actor && UUID.test(actor.sessionUuid || ''), 'AGENT_ID_REQUIRED', 'OUTBOX requires the current session UUID.');
  requireValue(typeof actor.name === 'string' && actor.name.trim() && actor.name.length <= 200,
    'AGENT_NAME_INVALID', 'The agent name must contain 1–200 characters.');
  return { sessionUuid: actor.sessionUuid.toLowerCase(), name: actor.name };
}
function fileIdentity(stat) {
  // Removing the publisher's temporary hard link can change nlink and ctime without changing the record.
  return { dev: String(stat.dev), ino: String(stat.ino), birthtimeNs: String(stat.birthtimeNs), size: String(stat.size),
    mtimeNs: String(stat.mtimeNs) };
}
function rootIdentity(stat) { return { dev: String(stat.dev), ino: String(stat.ino), birthtimeNs: String(stat.birthtimeNs) }; }
function bounded(value) {
  requireValue(length(JSON.stringify(value) + '\n') <= MAX_OUTPUT_BYTES, 'OUTBOX_OUTPUT_TOO_LARGE', 'The OUTBOX page exceeded its output budget.');
  return value;
}

// The OS/filesystem owner is trusted, as for the task store. Session UUIDs
// provide attribution and application-level filtering, never authentication.
export function validateOutboxProfile(profile, { required = false, checkDirectory = false, operationContext } = {}) {
  if (profile.outbox === undefined) {
    requireValue(!required, 'OUTBOX_NOT_CONFIGURED', 'Configure an existing OUTBOX folder explicitly in this project profile.');
    return null;
  }
  const config = profile.outbox;
  requireValue(config && typeof config === 'object' && !Array.isArray(config) && config.adapter === 'files',
    'OUTBOX_PROFILE_INVALID', 'OUTBOX supports the explicitly configured files adapter.');
  requireValue(Object.keys(config).every(k => ['adapter', 'directory', 'recipient', 'ownerSessionIds'].includes(k)),
    'OUTBOX_PROFILE_INVALID', 'The OUTBOX profile contains an unsupported field.');
  requireValue(typeof config.directory === 'string' && config.directory.trim() && !config.directory.includes('\0'),
    'OUTBOX_PROFILE_INVALID', 'OUTBOX directory must name an existing folder.');
  requireValue(typeof config.recipient === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/.test(config.recipient),
    'OUTBOX_PROFILE_INVALID', 'OUTBOX recipient must be a short project-configured ID.');
  requireValue(Array.isArray(config.ownerSessionIds) && config.ownerSessionIds.length <= 256 && config.ownerSessionIds.every(id => typeof id === 'string' && UUID.test(id)),
    'OUTBOX_PROFILE_INVALID', 'OUTBOX ownerSessionIds must be an explicit array of session UUIDs.');
  const owners = config.ownerSessionIds.map(id => id.toLowerCase());
  requireValue(new Set(owners).size === owners.length, 'OUTBOX_PROFILE_INVALID', 'OUTBOX owner UUIDs must be unique.');
  const directory = path.resolve(profile.root, config.directory);
  const result = { directory, recipient: config.recipient, owners,
    projectId: profile.projectId, projectTag: sha(profile.projectId).slice(0, 16) };
  if (!checkDirectory) return result;
  const identities = noSymlinkPath(path.parse(directory).root, directory, {}, { operationContext });
  if (operationContext) requireExecutionBudget(operationContext);
  const stat = fs.lstatSync(directory, { bigint: true });
  requireValue(stat.isDirectory(), 'OUTBOX_NOT_DIRECTORY', 'The configured OUTBOX must already be a plain directory.');
  if (operationContext) requireExecutionBudget(operationContext);
  const real = fs.realpathSync.native(directory);
  if (operationContext) requireExecutionBudget(operationContext);
  return { ...result, real, identities, identity: rootIdentity(stat) };
}
function assertRoot(config, operationContext) {
  checkPathIdentities(config.identities, { operationContext });
  if (operationContext) requireExecutionBudget(operationContext);
  const stat = fs.lstatSync(config.directory, { bigint: true });
  requireValue(stat.isDirectory() && !stat.isSymbolicLink() && equal(rootIdentity(stat), config.identity),
    'OUTBOX_DIRECTORY_CHANGED', 'The OUTBOX directory changed during the operation.');
  if (operationContext) requireExecutionBudget(operationContext);
  const real = fs.realpathSync.native(config.directory);
  requireValue(samePath(real, config.real), 'OUTBOX_DIRECTORY_CHANGED', 'The OUTBOX directory changed during the operation.');
  if (operationContext) requireExecutionBudget(operationContext);
}
function context(profile, actor, operationContext) {
  const config = validateOutboxProfile(profile, { required: true, checkDirectory: true, operationContext });
  const sender = actorOf(actor);
  return { config, actor: sender, owner: config.owners.includes(sender.sessionUuid) };
}
function messageId(config, senderId, requestId) { return `om-${config.projectTag}-${senderId}-${sha(requestId)}`; }
function namespace(id, ctx) {
  const match = typeof id === 'string' ? ID.exec(id) : null;
  requireValue(match, 'OUTBOX_MESSAGE_ID_INVALID', 'Use a complete OUTBOX message ID.');
  requireValue(match[1] === ctx.config.projectTag && (ctx.owner || match[2] === ctx.actor.sessionUuid),
    'OUTBOX_ACCESS_DENIED', 'This message is outside the current project or permitted sender view.');
  return { senderId: match[2], requestHash: match[3] };
}
function intent(config, sender, requestId, input) {
  requireValue(typeof requestId === 'string' && REQUEST.test(requestId), 'OUTBOX_REQUEST_ID_REQUIRED', 'Choose and retain a stable request ID before sending an OUTBOX message.');
  requireValue(input && typeof input === 'object' && !Array.isArray(input) && Object.keys(input).every(k => ['title', 'text'].includes(k)),
    'OUTBOX_INPUT_INVALID', 'OUTBOX send accepts title and text.');
  return { projectId: config.projectId, operation: 'outbox.send', requestId, sender, recipient: config.recipient,
    title: text(input.title, 'title', 512), text: text(input.text, 'text', 32768) };
}
// Read operations carry their original budget; a started send retains bounded reconciliation.
function readBytes(config, file, operationContext) {
  if (operationContext) requireExecutionBudget(operationContext);
  assertRoot(config, operationContext);
  if (operationContext) requireExecutionBudget(operationContext);
  const identities = noSymlinkPath(config.directory, file, {}, { operationContext });
  if (operationContext) requireExecutionBudget(operationContext);
  // A FIFO substituted after the pathname check must not wait for a writer.
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  let readFailed = false;
  try {
    if (operationContext) requireExecutionBudget(operationContext);
    const before = fs.fstatSync(descriptor, { bigint: true });
    requireValue(before.isFile() && before.size <= BigInt(MAX_RECORD_BYTES), 'OUTBOX_MESSAGE_INVALID', 'The message is not a bounded regular file.');
    if (operationContext) requireExecutionBudget(operationContext);
    const named = fs.lstatSync(file, { bigint: true });
    requireValue(!named.isSymbolicLink() && equal(fileIdentity(before), fileIdentity(named)), 'OUTBOX_MESSAGE_CHANGED', 'The message changed before reading.');
    const buffer = Buffer.alloc(MAX_RECORD_BYTES + 1);
    let used = 0;
    while (used < buffer.length) {
      if (operationContext) requireExecutionBudget(operationContext);
      const count = fs.readSync(descriptor, buffer, used, buffer.length - used, used);
      if (!count) break;
      used += count;
    }
    requireValue(used <= MAX_RECORD_BYTES, 'OUTBOX_MESSAGE_INVALID', 'The message exceeds its byte limit.');
    if (operationContext) requireExecutionBudget(operationContext);
    const after = fs.fstatSync(descriptor, { bigint: true });
    requireValue(equal(fileIdentity(before), fileIdentity(after)) && BigInt(used) === after.size,
      'OUTBOX_MESSAGE_CHANGED', 'The message changed while it was read.');
    if (operationContext) requireExecutionBudget(operationContext);
    checkPathIdentities(identities, { operationContext });
    if (operationContext) requireExecutionBudget(operationContext);
    requireValue(equal(fileIdentity(after), fileIdentity(fs.lstatSync(file, { bigint: true }))), 'OUTBOX_MESSAGE_CHANGED', 'The named message changed during reading.');
    if (operationContext) requireExecutionBudget(operationContext);
    assertRoot(config, operationContext);
    return { bytes: buffer.subarray(0, used), identity: fileIdentity(after) };
  } catch (error) {
    readFailed = true;
    throw error;
  } finally {
    try { fs.closeSync(descriptor); }
    catch (error) { if (!readFailed) throw error; }
  }
}
function readMessage(ctx, id, operationContext) {
  const parsed = namespace(id, ctx); // Check project AND sender before opening any body.
  const file = path.join(ctx.config.directory, id + '.json');
  const data = readBytes(ctx.config, file, operationContext);
  if (operationContext) requireExecutionBudget(operationContext);
  let record;
  try { record = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data.bytes)); }
  catch { fail('OUTBOX_MESSAGE_INVALID', 'The message JSON or UTF-8 is invalid.'); }
  const fields = ['schemaVersion', 'kind', 'messageId', 'projectId', 'recipient', 'requestId', 'requestDigest', 'sender', 'createdAt', 'title', 'text'];
  requireValue(record && typeof record === 'object' && !Array.isArray(record) && Object.keys(record).length === fields.length && fields.every(k => Object.hasOwn(record, k)) &&
    record.schemaVersion === 1 && record.kind === 'shift-outbox-message' && record.messageId === id && record.projectId === ctx.config.projectId && record.recipient === ctx.config.recipient,
  'OUTBOX_MESSAGE_INVALID', 'The message does not match this project and OUTBOX schema.');
  let normalized;
  try {
    requireValue(record.sender && Object.keys(record.sender).length === 2, 'OUTBOX_MESSAGE_INVALID', 'The sender record is invalid.');
    normalized = intent(ctx.config, actorOf(record.sender), record.requestId, { title: record.title, text: record.text });
  } catch { fail('OUTBOX_MESSAGE_INVALID', 'The message intent is invalid.'); }
  requireValue(normalized.sender.sessionUuid === parsed.senderId && messageId(ctx.config, normalized.sender.sessionUuid, record.requestId) === id &&
    record.requestDigest === sha(canonical(normalized)) && typeof record.createdAt === 'string' && Number.isFinite(Date.parse(record.createdAt)) && new Date(record.createdAt).toISOString() === record.createdAt,
  'OUTBOX_MESSAGE_INVALID', 'The message ID, intent digest or timestamp is invalid.');
  const contentSha256 = sha(data.bytes);
  return { ...data, record, sha256: contentSha256,
    snapshot: sha(canonical({ projectId: ctx.config.projectId, messageId: id, root: ctx.config.identity, file: data.identity, sha256: contentSha256 })) };
}
function sendResult(message, replayed, { cleanupPending = false, warning } = {}) {
  const record = message.record;
  return bounded({ ok: true, kind: 'outbox-written', messageId: record.messageId, requestId: record.requestId,
    requestDigest: record.requestDigest, recipient: record.recipient, createdAt: record.createdAt,
    bytes: message.bytes.length, replayed, written: true, delivery: 'local-file',
    ...(cleanupPending ? { cleanupPending: true } : {}),
    ...(warning ? { warning: { code: typeof warning.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(warning.code) ? warning.code : 'IO_ERROR' } } : {}) });
}
function publicationUnknown(messageId, requestId, error) {
  fail('OUTBOX_PUBLICATION_UNKNOWN', 'Publication may have completed. Reconcile the original configured OUTBOX directory and this same request before retrying; do not generate a replacement request.', {
    messageId, requestId, mayHavePublished: true,
    causeCode: /^[A-Z0-9_]+$/.test(error?.code || '') ? error.code : 'IO_ERROR',
  });
}

export function sendOutbox(profile, input, { actor, requestId, operationContext } = {}) {
  const executionContext = createExecutionContext({ operationContext });
  requireExecutionBudget(executionContext);
  const ctx = context(profile, actor);
  requireExecutionBudget(executionContext);
  const normalized = intent(ctx.config, ctx.actor, requestId, input);
  const requestDigest = sha(canonical(normalized));
  const id = messageId(ctx.config, ctx.actor.sessionUuid, requestId);
  const file = path.join(ctx.config.directory, id + '.json');
  const replay = (options) => {
    let existing;
    try { existing = readMessage(ctx, id); }
    catch (error) { publicationUnknown(id, requestId, error); }
    requireValue(existing.record.requestDigest === requestDigest, 'REQUEST_ID_CONFLICT', 'This sender-scoped OUTBOX request ID already has different input.');
    return sendResult(existing, true, options);
  };
  if (fs.existsSync(file)) {
    requireExecutionBudget(executionContext);
    return replay();
  }
  const record = { schemaVersion: 1, kind: 'shift-outbox-message', messageId: id, projectId: ctx.config.projectId,
    recipient: ctx.config.recipient, requestId, requestDigest, sender: ctx.actor, createdAt: new Date().toISOString(), title: normalized.title, text: normalized.text };
  assertRoot(ctx.config);
  let publication;
  try {
    publication = writeImmutableJson(ctx.config.directory, record,
      { id, maxBytes: MAX_RECORD_BYTES }, { operationContext: executionContext });
  } catch (error) {
    // A competing reservation may precede the final file. Reconcile this same
    // request, or retain an explicit unknown outcome without taking its lock.
    if (error?.code === 'EEXIST') {
      return replay({ cleanupPending: (error.details?.cleanupErrors?.length ?? 0) > 0 });
    }
    if (error?.details?.publicationAttempted) publicationUnknown(id, requestId, error);
    throw error;
  }
  // A normal helper return is known publication, including a deadline warning.
  // Keep the existing bounded readback even if the original budget just expired.
  let actual;
  try {
    assertRoot(ctx.config);
    try { const directoryFd = fs.openSync(ctx.config.directory, 'r'); try { fs.fsyncSync(directoryFd); } finally { fs.closeSync(directoryFd); } } catch {}
    actual = readMessage(ctx, id);
    requireValue(actual.record.requestDigest === requestDigest, 'OUTBOX_MESSAGE_INVALID', 'The published record does not match the attempted request.');
  } catch (error) { publicationUnknown(id, requestId, error); }
  return sendResult(actual, false, {
    cleanupPending: (publication.cleanupErrors?.length ?? 0) > 0, warning: publication.warning });
}

export function listOutbox(profile, { after = null, limit = 20 } = {}, { actor, operationContext } = {}) {
  const executionContext = createExecutionContext({ operationContext });
  requireExecutionBudget(executionContext);
  const ctx = context(profile, actor, executionContext);
  requireExecutionBudget(executionContext);
  requireValue(Number.isSafeInteger(limit) && limit >= 1 && limit <= 100, 'OUTBOX_LIMIT_INVALID', 'OUTBOX limit must be 1–100.');
  if (after !== null) namespace(after, ctx);
  assertRoot(ctx.config, executionContext);
  requireExecutionBudget(executionContext);
  const entries = [];
  let nameBytes = 0, scanFailed = false;
  const directory = fs.opendirSync(ctx.config.directory, { bufferSize: 1 });
  try {
    for (;;) {
      requireExecutionBudget(executionContext);
      const entry = directory.readSync();
      requireExecutionBudget(executionContext);
      if (entry === null) break;
      const bytes = length(entry.name);
      // Inspect one overflow entry, but never retain it or enumerate the tail.
      requireValue(entries.length < MAX_SCAN_NAMES && nameBytes + bytes <= MAX_SCAN_NAME_BYTES,
        'OUTBOX_SCAN_LIMIT', 'The OUTBOX directory exceeds this bounded scan; no empty result was inferred.');
      entries.push(entry.name);
      nameBytes += bytes;
    }
  } catch (error) {
    scanFailed = true;
    throw error;
  } finally {
    try { directory.closeSync(); }
    catch (error) { if (!scanFailed) throw error; }
  }
  let legacyCount = 0;
  const ids = [];
  for (const name of entries) {
    requireExecutionBudget(executionContext);
    const id = name.endsWith('.json') ? name.slice(0, -5) : '';
    const parsed = ID.exec(id);
    if (!parsed) { legacyCount++; continue; }
    // Foreign project and sender bodies are never opened, even for metadata.
    if (parsed[1] !== ctx.config.projectTag || (!ctx.owner && parsed[2] !== ctx.actor.sessionUuid)) continue;
    if (after === null || id > after) ids.push(id);
  }
  ids.sort();
  const result = { ok: true, kind: 'outbox-list', scope: ctx.owner ? 'all' : 'own',
    coverage: ctx.owner ? 'selected-project-generated' : 'current-sender-generated', snapshot: false,
    items: [], nextAfter: null, hasMore: false, legacy: { count: ctx.owner ? legacyCount : null, read: false }, complete: ctx.owner ? legacyCount === 0 : true };
  for (const id of ids) {
    if (result.items.length >= limit) break;
    const { record } = readMessage(ctx, id, executionContext);
    const item = { messageId: id, createdAt: record.createdAt, senderId: record.sender.sessionUuid,
      senderNamePreview: shortenUtf8(record.sender.name, 64), titlePreview: shortenUtf8(record.title, 96) };
    if (item.titlePreview !== record.title) item.titleShortened = true;
    if (item.senderNamePreview !== record.sender.name) item.senderNameShortened = true;
    const possible = { ...result, items: [...result.items, item], nextAfter: id, hasMore: true };
    if (length(JSON.stringify(possible) + '\n') > MAX_OUTPUT_BYTES) break;
    result.items.push(item);
  }
  requireValue(!ids.length || result.items.length > 0, 'OUTBOX_OUTPUT_TOO_LARGE', 'The OUTBOX metadata entry does not fit its output budget.');
  result.hasMore = result.items.length < ids.length;
  result.nextAfter = result.hasMore ? result.items.at(-1).messageId : null;
  requireExecutionBudget(executionContext);
  assertRoot(ctx.config, executionContext);
  return bounded(result);
}

export function showOutbox(profile, messageId, { offset = 0, sha256, snapshot, maxOutputBytes } = {}, { actor, operationContext } = {}) {
  const executionContext = createExecutionContext({ operationContext });
  requireExecutionBudget(executionContext);
  const ctx = context(profile, actor, executionContext);
  requireExecutionBudget(executionContext);
  namespace(messageId, ctx);
  requireValue(Number.isSafeInteger(offset) && offset >= 0, 'OUTBOX_OFFSET_INVALID', 'OUTBOX offset must be a nonnegative byte offset.');
  if (maxOutputBytes !== undefined) requireValue(Number.isInteger(maxOutputBytes) && maxOutputBytes >= 1024 && maxOutputBytes <= MAX_OUTPUT_BYTES,
    'OUTPUT_BUDGET_INVALID', 'The output budget must be between 1024 and 2048 UTF-8 bytes.');
  requireValue(offset === 0 || (typeof snapshot === 'string' && /^[0-9a-f]{64}$/.test(snapshot)),
    'OUTBOX_SNAPSHOT_REQUIRED', 'Continue with the snapshot returned by the first OUTBOX page.');
  if (snapshot !== undefined) requireValue(typeof snapshot === 'string' && /^[0-9a-f]{64}$/.test(snapshot), 'OUTBOX_SNAPSHOT_INVALID', 'The snapshot must be a complete SHA-256 token.');
  if (sha256 !== undefined) requireValue(typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256), 'OUTBOX_HASH_INVALID', 'The content SHA-256 must be complete.');
  const message = readMessage(ctx, messageId, executionContext);
  requireValue((snapshot === undefined || snapshot === message.snapshot) && (sha256 === undefined || sha256 === message.sha256),
    'OUTBOX_MESSAGE_CHANGED', 'The message content or file identity changed; restart from its first page.');
  requireValue(offset <= message.bytes.length, 'OUTBOX_OFFSET_INVALID', 'The offset is outside this message.');
  let end = Math.min(message.bytes.length, offset + (maxOutputBytes ?? PAGE_BYTES));
  while (end > offset && end < message.bytes.length && (message.bytes[end] & 0xc0) === 0x80) end--;
  let chunk;
  try { chunk = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(message.bytes.subarray(offset, end)); }
  catch { fail('OUTBOX_OFFSET_INVALID', 'The offset must be a UTF-8 character boundary.'); }
  requireValue(end > offset || offset === message.bytes.length,
    'OUTBOX_OFFSET_INVALID', 'The offset must be a UTF-8 character boundary.');
  const page = (text, used = length(text)) => ({ ok: true, kind: 'outbox-message-page', messageId, offset,
    nextOffset: offset + used < message.bytes.length ? offset + used : null,
    totalBytes: message.bytes.length, sha256: message.sha256, snapshot: message.snapshot, chunk: text });
  const complete = page(chunk, end - offset);
  if (maxOutputBytes === undefined || length(JSON.stringify(complete) + '\n') <= maxOutputBytes) return bounded(complete);
  // Try the full candidate first: EOF replaces the next byte offset with null.
  // Every proper prefix continues, so its complete encoded size is monotonic.
  const points = Array.from(chunk);
  let lower = 0;
  let upper = points.length - 1;
  while (lower < upper) {
    const middle = Math.ceil((lower + upper) / 2);
    const candidate = page(points.slice(0, middle).join(''));
    if (length(JSON.stringify(candidate) + '\n') <= maxOutputBytes) lower = middle;
    else upper = middle - 1;
  }
  requireValue(lower > 0, 'OUTBOX_OUTPUT_TOO_LARGE', 'The OUTBOX page cannot fit a complete character within its output budget.');
  return bounded(page(points.slice(0, lower).join('')));
}
