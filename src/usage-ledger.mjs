import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { ShiftError, fail, requireValue } from './errors.mjs';
import { checkPathIdentities, ensurePrivateDirectory, isWithin, noSymlinkPath } from './paths.mjs';
import { configuredSourcePath, privateSourceReason, sensitiveSourceRule, validateSourceReference } from './source-policy.mjs';
import { ADAPTERS, parseUsageText, usageAdapterVersion } from './usage-adapters.mjs';
import { METRIC_KEYS, ADDITIONAL_METRIC_KEYS, sanitizeUsageModality } from './usage-normalize.mjs';
import { PILOT_RAW_COUNTER_KEYS, PILOT_RECEIPT_FIELD_TYPES } from './usage-pilot-receipts.mjs';
import { normalizeUsageTime } from './usage-time.mjs';
import { normalizeUsageRole } from './usage-role.mjs';
import { requireExecutionBudget } from './execution-context.mjs';
import { matchesUsageQuality, validateUsageQuality } from './usage-filters.mjs';

export const USAGE_IMPORT_CLOSE_MESSAGE = 'The import committed, but the ledger did not close cleanly. Inspect usage status before starting another import.';
const IMPORT_CAUSE_CODE = /^[A-Z][A-Z0-9_]{0,95}$/;
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u;
const INTEGER = /^(0|[1-9][0-9]{0,127})$/u;
const LIMITS = Object.freeze({ sourceBytes: 64 * 1024 * 1024, events: 100000, ledgerBytes: 256 * 1024 * 1024 });
const JSONL_ADAPTERS = new Set(['claude-code', 'claude-transcript', 'codex', 'shift-audit']);
const META_KEYS = ['provider', 'model', 'client', 'agentId', 'sessionId', 'role', 'taskId', 'runId', 'attemptId', 'machineId', 'phase', 'serviceTier'];
const SOURCE_KEYS = ['adapter', 'version', 'scopeId', 'requestId', 'sourceId', 'schema', 'scope', 'serviceTierSource'];
const FILTER_KEYS = [...META_KEYS, 'from', 'to', 'quality', 'projectId', 'limit', 'offset'];
const sha = value => createHash('sha256').update(value).digest('hex');
const canonical = value => Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']'
  : value && typeof value === 'object' ? '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}'
    : JSON.stringify(value);
const equal = (a, b) => canonical(a) === canonical(b);
const bytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8');
const codeList = values => [...new Set((values || []).map(x => typeof x === 'string' ? x : x?.code).filter(x => /^[A-Z0-9_.:-]{1,120}$/u.test(x || '')))].slice(0,100);
const utc = normalizeUsageTime;
const safeId = (value, { nullable = true } = {}) => {
  if (value === undefined || value === null) {
    requireValue(nullable, 'USAGE_EVENT_INVALID', 'A stable usage identity is required.');
    return null;
  }
  requireValue(typeof value === 'string' && ID.test(value) && !sensitiveSourceRule(value), 'USAGE_EVENT_INVALID', 'A usage identifier is invalid or sensitive.');
  return value;
};

function safeRole(value, { nullable = true } = {}) {
  if (value === undefined || value === null) {
    requireValue(nullable, 'USAGE_ROLE_INVALID', 'A role filter requires a native role ID.');
    return null;
  }
  const role = normalizeUsageRole(value);
  requireValue(role !== null, 'USAGE_ROLE_INVALID', 'A usage role must match the native role ID domain.');
  return role;
}

function boundedInteger(value, fallback, min, max, label) {
  const resolved = value ?? fallback;
  requireValue(Number.isSafeInteger(resolved) && resolved >= min && resolved <= max, 'USAGE_PROFILE_INVALID', label + ' is outside its supported bound.');
  return resolved;
}

export function validateUsageProfile(profile, { required = false } = {}) {
  requireValue(profile && configuredSourcePath(profile.root) && typeof profile.projectId === 'string',
    'USAGE_PROFILE_INVALID', 'Select a valid project profile.');
  safeId(profile.projectId, { nullable: false });
  if (profile.usage === undefined) {
    requireValue(!required, 'USAGE_NOT_CONFIGURED', 'Configure local usage sources explicitly in the project profile.');
    return null;
  }
  const value = profile.usage;
  requireValue(value && !Array.isArray(value) && value.schemaVersion === 1 &&
    Object.keys(value).every(key => ['schemaVersion', 'allowedRoots', 'sources', 'maxSourceBytes', 'maxEvents', 'maxLedgerBytes', 'prices', 'comparisons', 'recoveryReceipts'].includes(key)),
  'USAGE_PROFILE_INVALID', 'Usage configuration must use supported schemaVersion 1 fields.');
  for (const key of ['prices', 'comparisons', 'recoveryReceipts']) requireValue(value[key] === undefined ||
    (Array.isArray(value[key]) && value[key].length <= 1000 && bytes(value[key]) <= 1024 * 1024),
  'USAGE_PROFILE_INVALID', 'Usage ' + key + ' must be a bounded array.');
  requireValue(Array.isArray(value.allowedRoots) && value.allowedRoots.length <= 32 && value.allowedRoots.every(configuredSourcePath),
    'USAGE_PROFILE_INVALID', 'Usage allowedRoots must explicitly list at most 32 local source roots.');
  requireValue(Array.isArray(value.sources) && value.sources.length <= 128,
    'USAGE_PROFILE_INVALID', 'Usage sources must be an explicit bounded array.');
  const sources = value.sources.map(source => {
    requireValue(source && !Array.isArray(source) && Object.keys(source).every(key => ['id', 'adapter', 'path', 'scopeId', 'context', 'format', 'mode', 'streaming'].includes(key)),
      'USAGE_PROFILE_INVALID', 'A usage source contains an unsupported field.');
    safeId(source.id, { nullable: false }); safeId(source.adapter, { nullable: false }); safeId(source.scopeId, { nullable: false });
    requireValue(ADAPTERS.includes(source.adapter), 'USAGE_PROFILE_INVALID', 'Usage source adapter is not supported.');
    validateSourceReference(source.path, 'USAGE_SOURCE');
    requireValue(source.format === undefined || ['json', 'jsonl'].includes(source.format), 'USAGE_PROFILE_INVALID', 'Usage format must be json or jsonl.');
    requireValue(!['shift-scenario-evidence', 'shift-pilot-receipt'].includes(source.adapter) || source.format === undefined || source.format === 'json',
      'USAGE_PROFILE_INVALID', 'Closed receipt and Scenario evidence adapters require complete JSON files.');
    requireValue(source.mode === undefined || ['request', 'session'].includes(source.mode), 'USAGE_PROFILE_INVALID', 'Usage mode must be request or session.');
    requireValue(source.streaming === undefined || typeof source.streaming === 'boolean', 'USAGE_PROFILE_INVALID', 'Usage streaming must be an explicit boolean.');
    const context = {};
    requireValue(source.context === undefined || (source.context && typeof source.context === 'object' && !Array.isArray(source.context)),
      'USAGE_PROFILE_INVALID', 'Usage context must be a bounded metadata object.');
    for (const [key, val] of Object.entries(source.context || {})) {
      requireValue([...META_KEYS, 'turnId', 'requestId', 'timestamp'].includes(key), 'USAGE_PROFILE_INVALID', 'Usage context has an unsupported field.');
      if (key === 'timestamp') { requireValue(utc(val), 'USAGE_PROFILE_INVALID', 'Context timestamp must be ISO UTC-compatible.'); context[key] = utc(val); }
      else context[key] = key === 'role' ? safeRole(val) : safeId(val);
    }
    const filename = path.resolve(profile.root, source.path);
    requireValue(!privateSourceReason(filename), 'USAGE_SOURCE_REFUSED', 'Private metadata and credential files are not usage sources.');
    return { ...source, context, filename, format: source.format || (JSONL_ADAPTERS.has(source.adapter) ? 'jsonl' : 'json') };
  });
  requireValue(new Set(sources.map(source => source.id)).size === sources.length, 'USAGE_PROFILE_INVALID', 'Usage source IDs must be unique.');
  const roots = value.allowedRoots.map(root => { validateSourceReference(root, 'USAGE_SOURCE'); return path.resolve(profile.root, root); });
  const root = path.resolve(profile.root);
  const privateRoot = path.join(root, '.nomera-shift');
  requireValue(!profile.privateRoot || path.resolve(profile.privateRoot) === privateRoot, 'USAGE_PROFILE_INVALID', 'Usage storage is confined to this project private directory.');
  return { root, privateRoot, projectId: profile.projectId, roots, sources,
    directory: path.join(privateRoot, 'usage'), database: path.join(privateRoot, 'usage', 'ledger.sqlite'),
    maxSourceBytes: boundedInteger(value.maxSourceBytes, LIMITS.sourceBytes, 1, LIMITS.sourceBytes, 'maxSourceBytes'),
    maxEvents: boundedInteger(value.maxEvents, LIMITS.events, 1, LIMITS.events, 'maxEvents'),
    maxLedgerBytes: boundedInteger(value.maxLedgerBytes, 128 * 1024 * 1024, 32768, LIMITS.ledgerBytes, 'maxLedgerBytes'),
  };
}

function fileIdentity(stat) {
  return Object.fromEntries(['dev', 'ino', 'birthtimeNs'].map(key => [key, String(stat[key])]));
}
function sameSnapshot(a, b) { return ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(key => a[key] === b[key]); }

function sourceSnapshot(config, source, { operationContext } = {}) {
  const runtime = { operationContext };
  const read = invoke => usagePhase(operationContext, invoke);
  usageBudget(operationContext);
  requireValue(config.roots.some(root => isWithin(root, source.filename)), 'USAGE_SOURCE_OUTSIDE_ROOTS', 'The source is outside the configured usage roots.');
  for (const root of config.roots.filter(root => isWithin(root, source.filename))) {
    noSymlinkPath(path.parse(root).root, root, {}, runtime);
    requireValue(read(() => fs.lstatSync(root)).isDirectory(), 'USAGE_SOURCE_ROOT_INVALID', 'A source root must be an existing directory.');
  }
  const identities = noSymlinkPath(path.parse(source.filename).root, source.filename, {}, runtime);
  const named = read(() => fs.lstatSync(source.filename, { bigint: true }));
  requireValue(named.isFile() && named.size <= config.maxSourceBytes, 'USAGE_SOURCE_TOO_LARGE', 'The usage source must be a bounded regular file.');
  usageBudget(operationContext);
  const fd = fs.openSync(source.filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  let snapshot, failed = false;
  try {
    usageBudget(operationContext);
    const before = read(() => fs.fstatSync(fd, { bigint: true }));
    requireValue(before.isFile() && sameSnapshot(before, named), 'USAGE_SOURCE_CHANGED', 'The usage source changed before observation.');
    const buffer = Buffer.allocUnsafe(Number(before.size) + 1);
    let used = 0;
    while (used < buffer.length) {
      const n = read(() => fs.readSync(fd, buffer, used, buffer.length - used, null));
      if (!n) break;
      used += n;
    }
    requireValue(BigInt(used) === before.size && sameSnapshot(before, read(() => fs.fstatSync(fd, { bigint: true }))) &&
      sameSnapshot(before, read(() => fs.lstatSync(source.filename, { bigint: true }))),
    'USAGE_SOURCE_CHANGED', 'The source changed while reading; no checkpoint was advanced.');
    checkPathIdentities(identities, runtime);
    const data = buffer.subarray(0, used);
    snapshot = read(() => ({ data, sha256: sha(data), identity: fileIdentity(before), size: used }));
  } catch (error) { failed = true; throw error; }
  finally { closeUsageResource(() => fs.closeSync(fd), failed); }
  usageBudget(operationContext);
  return snapshot;
}

// Optional context bounds shared I/O phases; legacy callers keep their native behaviour.
function usageBudget(context) { if (context !== undefined) requireExecutionBudget(context); }
function usagePhase(context, invoke) {
  usageBudget(context);
  const value = invoke();
  usageBudget(context);
  return value;
}
function closeUsageResource(close, failed) {
  try { close(); } catch (error) { if (!failed) throw error; }
}

function inspectStorage(config, { create = false, operationContext } = {}) {
  const runtime = { operationContext };
  const read = invoke => usagePhase(operationContext, invoke);
  noSymlinkPath(path.parse(config.root).root, config.root, {}, runtime);
  if (create) ensurePrivateDirectory(config.root, path.join('.nomera-shift', 'usage'), runtime);
  else {
    for (const item of [config.privateRoot, config.directory]) {
      try { requireValue(read(() => fs.lstatSync(item)).isDirectory() && !read(() => fs.lstatSync(item)).isSymbolicLink(), 'USAGE_STORAGE_REFUSED', 'Usage storage must use plain directories.'); }
      catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    }
  }
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const candidate = config.database + suffix;
    noSymlinkPath(config.root, candidate, { finalMayBeMissing: true }, runtime);
    try {
      const stat = read(() => fs.lstatSync(candidate));
      requireValue(stat.isFile() && stat.size <= config.maxLedgerBytes, 'USAGE_STORAGE_REFUSED', 'A usage database component is invalid or too large.');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return read(() => fs.existsSync(config.database));
}

function storedAdapterVersion(source) {
  requireValue(source && typeof source === 'object' && !Array.isArray(source),
    'USAGE_ADAPTER_VERSION_INVALID', 'Stored usage source version metadata is invalid.');
  // Only an absent property is legacy v1. Malformed values are not downgraded.
  if (!Object.hasOwn(source, 'adapterVersion')) return '1';
  requireValue(typeof source.adapterVersion === 'string' && /^[1-9][0-9]{0,15}$/u.test(source.adapterVersion),
    'USAGE_ADAPTER_VERSION_INVALID', 'Stored usage adapter version must be a canonical integer string.');
  return source.adapterVersion;
}
function requireCompatibleAdapter(source, stored) {
  if (stored) requireValue(storedAdapterVersion(stored) === usageAdapterVersion(source.adapter),
    'USAGE_ADAPTER_REIMPORT_REQUIRED',
    'The saved source uses a different adapter version. Preserve this ledger and explicitly reimport authorized sources into a fresh owned project profile.');
}

export function openLedger(config, { write = false, importSource = null, operationContext } = {}) {
  const read = invoke => usagePhase(operationContext, invoke);
  const exists = inspectStorage(config, { create: write, operationContext });
  if (!exists && !write) return null;
  // A Claude version check must not open dirty/WAL storage for recovery first.
  // This is a stable-storage preflight, not a lock against external writers.
  if (!write || (exists && importSource?.adapter === 'claude-code')) {
    for (const suffix of ['-journal', '-wal', '-shm']) requireValue(!read(() => fs.existsSync(config.database + suffix)),
      'USAGE_STORAGE_BUSY', 'Retry after the usage writer closes its journal; guarded opens do not recover existing sidecars.');
    usageBudget(operationContext);
    const fd = fs.openSync(config.database, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    let failed = false;
    try {
      usageBudget(operationContext);
      const header = Buffer.alloc(20);
      requireValue(read(() => fs.readSync(fd, header, 0, 20, 0)) === 20 && header[18] === 1 && header[19] === 1,
        'USAGE_STORAGE_REFUSED', 'Usage inspection and Claude imports require the private DELETE-journal SQLite format.');
    } catch (error) { failed = true; throw error; }
    finally { closeUsageResource(() => fs.closeSync(fd), failed); }
    usageBudget(operationContext);
  }
  usageBudget(operationContext);
  const db = new DatabaseSync(config.database, { readOnly: !write,
    timeout: operationContext === undefined ? 1000 : Math.min(1000, requireExecutionBudget(operationContext)), allowExtension: false });
  try {
    usageBudget(operationContext);
    const query = sql => read(() => db.prepare(sql));
    const assertIdentity = () => requireValue(read(() => query('SELECT value FROM metadata WHERE key=?').get('schemaVersion'))?.value === '1' &&
      read(() => query('SELECT value FROM metadata WHERE key=?').get('projectId'))?.value === config.projectId,
    'USAGE_STORAGE_IDENTITY', 'The usage ledger has a different project identity or unsupported schema.');
    // Existing ledgers are identified before any write pragma or schema mutation.
    if (exists) assertIdentity();
    // Refuse incompatible imports before write pragmas or schema operations.
    // The transaction repeats this check before changing records/checkpoints.
    if (exists && write && importSource) {
      const row = read(() => query('SELECT json FROM sources WHERE id=?').get(importSource.id));
      if (row) requireCompatibleAdapter(importSource, JSON.parse(row.json));
    }
    if (write) {
      read(() => db.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;'));
      if (!exists) {
        usageBudget(operationContext);
        try { fs.chmodSync(config.database, 0o600); } catch { /* Windows ACLs inherit the private project directory. */ }
        usageBudget(operationContext);
      }
      read(() => db.exec('CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);' +
        'CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY, json TEXT NOT NULL, fingerprint TEXT NOT NULL, source_id TEXT NOT NULL, generation TEXT NOT NULL);' +
        'CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY, json TEXT NOT NULL);' +
        'CREATE TABLE IF NOT EXISTS sightings (event_id TEXT NOT NULL, source_id TEXT NOT NULL, PRIMARY KEY (event_id, source_id));' +
        'CREATE TABLE IF NOT EXISTS conflicts (event_id TEXT NOT NULL, fingerprint TEXT NOT NULL, source_id TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (event_id, fingerprint));'));
      read(() => query('INSERT OR IGNORE INTO metadata(key,value) VALUES (?,?)').run('schemaVersion', '1'));
      read(() => query('INSERT OR IGNORE INTO metadata(key,value) VALUES (?,?)').run('projectId', config.projectId));
    } else read(() => db.exec('PRAGMA query_only = ON;'));
    if (!exists) assertIdentity();
    return db;
  } catch (error) { closeUsageResource(() => db.close(), true); throw error; }
}

const RAW_USAGE_KEYS = new Set([
  'input_tokens','output_tokens','prompt_tokens','completion_tokens','total_tokens','cached_input_tokens','reasoning_output_tokens',
  'cache_read_input_tokens','cache_creation_input_tokens','cache_creation','ephemeral_5m_input_tokens','ephemeral_1h_input_tokens',
  'input_tokens_details','output_tokens_details','prompt_tokens_details','completion_tokens_details','cached_tokens','cache_write_tokens',
  'cache_write_tokens_details','ttl_12h_tokens','ttl_30m_tokens','reasoning_tokens','audio_tokens','image_tokens',
  'promptTokenCount','candidatesTokenCount','cachedContentTokenCount','thoughtsTokenCount','toolUsePromptTokenCount','totalTokenCount',
  'call','control_call','backend_dispatch','backend_dispatches_total','delivered_serialized_bytes','delivered_text_bytes',
  'observed_stdout_bytes','observed_stderr_bytes','captured_bytes',
  'calls','cliCount','connections','cataloguePages','maximumNeutralResultBytes','maximumActualSdkResultBytes',
  'maximumDecodedIncomingFrameBytes','maximumDecodedOutgoingFrameBytes',
  'providerCalls','inspect','snapshot','input','capture','focus','controllerModelCalls','controllerDurationMs',
  ...PILOT_RAW_COUNTER_KEYS,
]);
const MODALITY_RAW_COUNT = /^(promptTokensDetails|cacheTokensDetails|candidatesTokensDetails|toolUsePromptTokensDetails)\.[0-5]\.tokenCount$/u;
function numericTree(value, depth = 0) {
  if (depth > 5) return undefined;
  if (typeof value === 'string' && INTEGER.test(value)) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (!value || Array.isArray(value) || typeof value !== 'object') return undefined;
  const result = {};
  for (const [key, child] of Object.entries(value).slice(0,80)) {
    if (!/^[a-zA-Z][a-zA-Z0-9_.]{0,159}$/u.test(key) || !key.split('.').every(part => RAW_USAGE_KEYS.has(part)) && !MODALITY_RAW_COUNT.test(key)) continue;
    const clean = numericTree(child, depth + 1);
    if (clean !== undefined) result[key] = clean;
  }
  return Object.keys(result).length ? result : undefined;
}

function sanitizeCheckpoint(value) {
  if (!value || typeof value !== 'object') return null;
  const clean = { schemaVersion: 1 };
  for (const key of ['sessionId', 'model', 'turnId']) clean[key] = safeId(value[key]);
  clean.sessionStart = utc(value.sessionStart);
  for (const key of ['mixedModels', 'forked']) clean[key] = value[key] === true;
  clean.ordinal = Number.isSafeInteger(value.ordinal) && value.ordinal >= 0 ? value.ordinal : 0;
  if (value.anthropicMessage?.id) clean.anthropicMessage = {
    id: safeId(value.anthropicMessage.id, { nullable: false }), model: safeId(value.anthropicMessage.model),
    serviceTier: safeId(value.anthropicMessage.serviceTier),
    usage: numericTree(value.anthropicMessage.usage) || {},
  };
  if (value.audit && typeof value.audit === 'object' && !Array.isArray(value.audit)) {
    clean.audit = { started: value.audit.started === true, closed: value.audit.closed === true };
    for (const key of ['lastMonotonicNs', 'toolCalls', 'toolResults', 'backendDispatches', 'backendResults', 'serviceRequests']) {
      const val = value.audit[key];
      requireValue((key === 'lastMonotonicNs' && val === null) || (typeof val === 'string' && INTEGER.test(val)),
        'USAGE_CHECKPOINT_INVALID', 'Audit state requires exact bounded numeric counters.');
      clean.audit[key] = val;
    }
  }
  requireValue(bytes(clean) <= 8192, 'USAGE_CHECKPOINT_INVALID', 'Parser state exceeds the bounded metadata contract.');
  return clean;
}

export function sanitizeEvent(input, config, source) {
  requireValue(input && typeof input === 'object' && input.schemaVersion === 1 && input.projectId === config.projectId,
    'USAGE_EVENT_INVALID', 'A usage event must match the selected project and schema.');
  const event = { schemaVersion: 1, id: safeId(input.id, { nullable: false }), projectId: config.projectId };
  for (const key of META_KEYS) event[key] = key === 'role' ? safeRole(input[key]) : safeId(input[key]);
  event.timestamp = utc(input.timestamp);
  event.observedAt = utc(input.observedAt);
  requireValue(['final', 'partial'].includes(input.status), 'USAGE_EVENT_INVALID', 'A usage event must declare final or partial status.');
  requireValue(['request', 'turn', 'session'].includes(input.granularity), 'USAGE_EVENT_INVALID', 'A usage event must declare its accounting granularity.');
  event.status = input.status; event.granularity = input.granularity;
  event.overlapKey = safeId(input.overlapKey);
  event.revision = typeof input.revision === 'number' && Number.isSafeInteger(input.revision) && input.revision >= 0
    ? String(input.revision) : typeof input.revision === 'string' && INTEGER.test(input.revision) ? input.revision : null;
  event.metrics = {};
  for (const key of METRIC_KEYS) {
    const item = input.metrics?.[key];
    if (!item || item.value === null || item.value === undefined) {
      event.metrics[key] = { value: null, quality: 'unknown', reason: /^[A-Za-z0-9._:-]{1,120}$/u.test(item?.reason || '') ? item.reason : 'not-observed' };
      continue;
    }
    requireValue(typeof item.value === 'string' && INTEGER.test(item.value) && ['measured', 'estimated'].includes(item.quality),
      'USAGE_EVENT_INVALID', 'Usage counters require exact nonnegative decimal strings and explicit quality.');
    event.metrics[key] = { value: item.value, quality: item.quality,
      ...(typeof item.reason === 'string' && /^[A-Za-z0-9._:-]{1,120}$/u.test(item.reason) ? { reason: item.reason } : {}) };
  }
  event.source = {};
  for (const key of SOURCE_KEYS) event.source[key] = safeId(input.source?.[key]);
  requireValue(event.source.scopeId === source.scopeId && event.source.adapter === source.adapter,
    'USAGE_EVENT_INVALID', 'Usage provenance does not match the configured source.');
  event.source.sourceId = source.id;
  event.source.cumulative = input.source?.cumulative === true;
  if (Number.isSafeInteger(input.source?.order) && input.source.order >= 0) event.source.order = input.source.order;
  if (input.source?.estimator) {
    const value = input.source.estimator;
    requireValue(value && typeof value === 'object' &&
      ['visible-input', 'visible-output', 'visible-tool-io', 'visible-messages', 'visible-content'].includes(value.contentScope) &&
      typeof value.contentSha256 === 'string' && /^[a-f0-9]{64}$/iu.test(value.contentSha256),
    'USAGE_EVENT_INVALID', 'Estimated usage requires bounded estimator provenance.');
    event.source.estimator = { name: safeId(value.name, { nullable: false }), version: safeId(value.version, { nullable: false }),
      model: safeId(value.model, { nullable: false }), contentScope: value.contentScope, contentSha256: value.contentSha256.toLowerCase() };
    requireValue(event.source.estimator.model === event.model, 'USAGE_EVENT_INVALID', 'The estimator model must match the estimated event.');
  }
  if (input.source?.scenario) {
    const value = input.source.scenario;
    requireValue(source.adapter === 'shift-scenario-evidence' && value && !Array.isArray(value) &&
      Object.keys(value).every(key => ['runId', 'scenarioId', 'invocationId', 'recordedOutcome', 'intervalVerification', 'nativeAcceptance'].includes(key)) &&
      (value.recordedOutcome === null || ['passed', 'failed', 'blocked', 'cancelled', 'unknown'].includes(value.recordedOutcome)) &&
      ['event-segment-correlated', 'unverifiable-or-interrupted'].includes(value.intervalVerification) && value.nativeAcceptance === 'not_claimed',
      'USAGE_EVENT_INVALID', 'Scenario evidence must retain a bounded separate source identity.');
    event.source.scenario = { runId: safeId(value.runId, { nullable: false }), scenarioId: safeId(value.scenarioId, { nullable: false }),
      invocationId: safeId(value.invocationId, { nullable: false }), recordedOutcome: value.recordedOutcome,
      intervalVerification: value.intervalVerification, nativeAcceptance: 'not_claimed' };
  }
  if (input.source?.receipt) {
    requireValue(source.adapter === 'shift-pilot-receipt' && input.source.receipt && !Array.isArray(input.source.receipt) &&
      Object.keys(input.source.receipt).every(key => Object.hasOwn(PILOT_RECEIPT_FIELD_TYPES, key)),
      'USAGE_EVENT_INVALID', 'Pilot receipt provenance must use bounded typed fields.');
    const clean = {};
    for (const [key, value] of Object.entries(input.source.receipt)) {
      if (value === null) { clean[key] = null; continue; }
      const type = PILOT_RECEIPT_FIELD_TYPES[key];
      if (type === 'id') clean[key] = safeId(value, { nullable: false });
      else if (type === 'time') { requireValue(utc(value), 'USAGE_EVENT_INVALID', 'Receipt time must be explicit ISO time.'); clean[key] = utc(value); }
      else {
        const valid = type === 'count' ? typeof value === 'string' && INTEGER.test(value)
          : type === 'boolean' ? typeof value === 'boolean'
            : typeof value === 'string' && (type === 'sha256' ? /^[a-f0-9]{64}$/u : /^[a-f0-9]{40}$/u).test(value);
        requireValue(valid, 'USAGE_EVENT_INVALID', 'Receipt numeric and hash fields must match their declared type.');
        clean[key] = value;
      }
    }
    requireValue(clean.kind && clean.component && clean.sha256 && clean.observationKey, 'USAGE_EVENT_INVALID', 'Receipt identity is required.');
    event.source.receipt = clean;
  }
  if (input.modality !== undefined && event.provider === 'google') {
    const normalized = sanitizeUsageModality(input.modality, event.metrics);
    if (normalized !== null) event.modality = normalized;
  }
  if (input.reportedCost) {
    const value = input.reportedCost;
    requireValue(value && typeof value.amount === 'string' && /^(0|[1-9][0-9]{0,20})(\.[0-9]{1,18})?$/u.test(value.amount) &&
      /^[A-Z]{3}$/u.test(value.currency || '') && value.basis === 'client-estimate' && value.aggregation === 'snapshot',
    'USAGE_EVENT_INVALID', 'Reported client cost requires a nonnegative decimal snapshot and explicit currency.');
    event.reportedCost = { amount: value.amount, currency: value.currency, basis: 'client-estimate', aggregation: 'snapshot',
      scopeId: safeId(value.scopeId, { nullable: false }), sourceField: safeId(value.sourceField, { nullable: false }) };
  }
  event.rawUsage = numericTree(input.rawUsage) || {};
  // Estimate metadata and pricing stay numeric/reference-only; raw prompts are never retained.
  if (input.estimate && typeof input.estimate === 'object') {
    event.estimate = {};
    for (const key of ['method', 'version', 'scope', 'tokenizer']) event.estimate[key] = safeId(input.estimate[key]);
  }
  requireValue(bytes(event) <= 32768, 'USAGE_EVENT_TOO_LARGE', 'A normalized usage record exceeded its bounded representation.');
  return event;
}

// Schema-1 rows written before an additive counter existed are read without a
// database migration. Missing fields are unknown, never reconstructed as zero.
function metricSchemaView(event) {
  const missing = ADDITIONAL_METRIC_KEYS.filter(key => !Object.hasOwn(event.metrics || {}, key));
  if (!missing.length) return event;
  return { ...event, metrics: { ...event.metrics, ...Object.fromEntries(missing.map(key =>
    [key, { value: null, quality: 'unknown', reason: 'METRIC_NOT_IN_SOURCE_SCHEMA' }])) } };
}
function semantic(event) {
  const { source, timestamp, observedAt, rawUsage, revision, metrics, ...rest } = event;
  // Unknown additive dimensions have no historical measurement to compare.
  // Omitting only those dimensions keeps legacy fingerprints comparable and
  // prevents a duplicate source from manufacturing a schema-only conflict.
  const comparableMetrics = Object.fromEntries(Object.entries(metrics).filter(([key, item]) =>
    !ADDITIONAL_METRIC_KEYS.includes(key) || item?.value !== null && item?.value !== undefined));
  // New receipt adapters carry accounting facts outside additive metrics.
  // Preserve those facts in conflict detection; a receipt file's own bytes/hash
  // describe its serialization, while sibling/proof bindings remain material.
  const accounting = source.adapter === 'shift-scenario-evidence'
    ? { rawUsage, scenario: source.scenario }
    : source.adapter === 'shift-pilot-receipt'
      ? { rawUsage, receipt: Object.fromEntries(Object.entries(source.receipt || {})
        .filter(([key]) => key !== 'sha256' && key !== 'bytes')) }
      : null;
  return { ...rest, metrics: comparableMetrics, ...(accounting ? { accounting } : {}),
    source: { scopeId: source.scopeId, requestId: source.requestId, cumulative: source.cumulative, ...(source.estimator ? { estimator: source.estimator } : {}) } };
}
function attributionSame(a, b) {
  return [...META_KEYS.filter(key => key !== 'model'), 'projectId', 'granularity', 'overlapKey'].every(key => a[key] === b[key]) &&
    a.source.scopeId === b.source.scopeId && a.source.requestId === b.source.requestId;
}
function monotonicObserved(a, b) {
  if (!attributionSame(a, b)) return false;
  let advanced = false;
  for (const key of METRIC_KEYS) {
    const old = a.metrics[key], next = b.metrics[key];
    if (old.value !== null && next.value === null) return false;
    if (old.value === null && next.value !== null) { advanced = true; continue; }
    if (old.value !== null) {
      if (old.quality !== next.quality || BigInt(next.value) < BigInt(old.value)) return false;
      advanced ||= BigInt(next.value) > BigInt(old.value);
    }
  }
  return advanced && (a.model === b.model || b.model === null);
}
function revisionNewer(a, b) {
  return a.revision !== null && b.revision !== null && BigInt(b.revision) > BigInt(a.revision) &&
    attributionSame(a, b) && a.model === b.model;
}

function cleanCoverage(parsed, reasons = []) {
  const result = codeList([...(parsed?.coverage?.reasons || []), ...(parsed?.diagnostics || []), ...reasons]);
  if (parsed?.coverage?.complete !== true && result.length === 0) result.push('SOURCE_COVERAGE_UNKNOWN');
  return { complete: parsed?.coverage?.complete === true && result.length === 0, reasons: result,
    observedRecords: Number.isSafeInteger(parsed?.coverage?.observedRecords) ? parsed.coverage.observedRecords : null,
    acceptedRecords: Number.isSafeInteger(parsed?.coverage?.acceptedRecords) ? parsed.coverage.acceptedRecords : null };
}

/** Explicit import only. No model calls, raw transcript persistence or implicit source discovery. */
export function importUsage(profile, { sourceId } = {}, { parse = parseUsageText, operationContext, outputFits } = {}) {
  usageBudget(operationContext);
  requireValue(outputFits === undefined || typeof outputFits === 'function', 'USAGE_IMPORT_INVALID', 'Use a trusted import receipt admission function.');
  const phase = invoke => usagePhase(operationContext, invoke);
  const config = validateUsageProfile(profile, { required: true });
  const source = config.sources.find(item => item.id === sourceId);
  requireValue(source, 'USAGE_SOURCE_UNKNOWN', 'Choose one explicitly configured usage source ID.');
  const snapshot = sourceSnapshot(config, source, { operationContext }); // Refuse source before any storage creation.
  const sourceConfigHash = sha(canonical({ ...source, allowedRoots: config.roots }));
  const db = openLedger(config, { write: true, importSource: source, operationContext });
  const query = sql => phase(() => db.prepare(sql));
  let transaction = false, failed = false, committedResult;
  const commit = result => {
    if (outputFits) requireValue(outputFits(result) === true, 'USAGE_OUTPUT_TOO_LARGE',
      'Import events and checkpoint were not committed because the complete receipt cannot fit the output budget.');
    usageBudget(operationContext);
    db.exec('COMMIT');
    transaction = false;
    committedResult = result;
    // Acknowledged COMMIT is the completion boundary. Only resource cleanup remains.
  };
  try {
    usageBudget(operationContext);
    db.exec('BEGIN IMMEDIATE'); transaction = true;
    usageBudget(operationContext);
    const row = phase(() => query('SELECT json FROM sources WHERE id=?').get(source.id));
    const old = row ? JSON.parse(row.json) : null;
    requireCompatibleAdapter(source, old);
    const continued = old && old.configHash === sourceConfigHash && equal(old.identity, snapshot.identity) &&
      old.offset <= snapshot.size && old.prefixSha256 === sha(snapshot.data.subarray(0, old.offset));
    // Older decoders stripped a BOM at any resumed boundary without counting it.
    // A partial legacy position cannot prove which bytes were already consumed.
    const ambiguousLegacyBom = continued && source.format === 'jsonl' && old.byteCheckpointVersion !== 1 &&
      old.offset > 0 && old.offset !== old.observedBytes &&
      snapshot.data.subarray(0, old.observedBytes).includes(UTF8_BOM);
    requireValue(!ambiguousLegacyBom, 'USAGE_CHECKPOINT_RECONCILIATION_REQUIRED',
      'The saved partial byte position may exclude a UTF-8 BOM. Preserve this ledger and explicitly reimport authorized sources into a fresh owned project profile.');
    const unchanged = continued && old.snapshotSha256 === snapshot.sha256 && old.offset === snapshot.size;
    if (unchanged) {
      old.checkedAt = new Date().toISOString();
      phase(() => query('UPDATE sources SET json=? WHERE id=?').run(JSON.stringify(old), source.id));
      const result = { ok: true, sourceId, status: 'unchanged', inserted: 0, updated: 0, duplicates: 0, conflicts: 0,
        parsedBytes: 0, observedSourceBytes: snapshot.size, coverage: old.coverage, checkpoint: { offset: old.offset, sha256: snapshot.sha256 } };
      commit(result);
      return result;
    }
    const delta = continued && source.format === 'jsonl';
    const offset = delta ? old.offset : 0;
    const input = snapshot.data.subarray(offset);
    const bomBytes = input.subarray(0, UTF8_BOM.length).equals(UTF8_BOM) ? UTF8_BOM.length : 0;
    let text;
    usageBudget(operationContext);
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(input); }
    catch { fail('USAGE_SOURCE_ENCODING', 'Usage sources must contain valid UTF-8 bytes.'); }
    usageBudget(operationContext);
    let parsed;
    try {
      parsed = phase(() => parse(text, { adapter: source.adapter, format: source.format, mode: source.mode, streaming: source.streaming, sourceId, scopeId: source.scopeId,
        projectId: config.projectId, context: source.context, ...(delta ? { checkpoint: old.parserCheckpoint } : {}) }));
    } catch (error) {
      if (error?.name === 'ShiftError') throw error;
      fail('USAGE_PARSE_FAILED', 'The configured usage adapter could not parse this source.');
    }
    requireValue(parsed && Array.isArray(parsed.events) && parsed.events.length <= config.maxEvents, 'USAGE_PARSE_INVALID', 'The parser exceeded its bounded event contract.');
    const consumedTextBytes = parsed.consumedBytes ?? Buffer.byteLength(text, 'utf8');
    requireValue(Number.isSafeInteger(consumedTextBytes) && consumedTextBytes >= 0 && consumedTextBytes <= input.length - bomBytes,
      'USAGE_CHECKPOINT_INVALID', 'The parser returned an invalid source checkpoint.');
    // Keep JSON's existing BOM-free parser input, but checkpoint original bytes.
    const consumed = consumedTextBytes + bomBytes;
    const generation = continued ? old.generation : randomUUID();
    const counts = { inserted: 0, updated: 0, duplicates: 0, conflicts: 0 };
    const seen = new Set();
    const find = query('SELECT json, fingerprint, source_id, generation FROM records WHERE id=?');
    const insert = query('INSERT INTO records(id,json,fingerprint,source_id,generation) VALUES (?,?,?,?,?)');
    const update = query('UPDATE records SET json=?,fingerprint=?,source_id=?,generation=? WHERE id=?');
    const sighting = query('INSERT OR IGNORE INTO sightings(event_id,source_id) VALUES (?,?)');
    const conflict = query('INSERT OR IGNORE INTO conflicts(event_id,fingerprint,source_id,at) VALUES (?,?,?,?)');
    const now = new Date().toISOString();
    for (const raw of parsed.events) {
      const event = phase(() => sanitizeEvent(raw, config, source));
      const fingerprint = sha(canonical(semantic(event)));
      const previous = phase(() => find.get(event.id));
      if (!previous) { phase(() => insert.run(event.id, JSON.stringify(event), fingerprint, sourceId, generation)); counts.inserted += 1; }
      else {
        const oldEvent = metricSchemaView(JSON.parse(previous.json));
        if (previous.fingerprint === fingerprint || sha(canonical(semantic(oldEvent))) === fingerprint) {
          counts.duplicates += 1;
          // Equal counters can still carry a newer ordering watermark. Preserve
          // the original attribution/source ownership while recording that fact;
          // otherwise a late intermediate revision could replace fresh usage.
          if (event.revision !== null && (oldEvent.revision === null || BigInt(event.revision) > BigInt(oldEvent.revision)) &&
              attributionSame(oldEvent, event) && oldEvent.model === event.model) {
            phase(() => update.run(JSON.stringify({ ...oldEvent, revision: event.revision }), previous.fingerprint,
              previous.source_id, previous.generation, event.id));
          }
        } else {
          const finalized = oldEvent.status === 'partial' && event.status === 'final' && attributionSame(oldEvent, event) && oldEvent.model === event.model;
          const sameOrderedSource = previous.source_id === sourceId && previous.generation === generation &&
            (continued || seen.has(event.id));
          const newer = revisionNewer(oldEvent, event) ||
            (sameOrderedSource && ((oldEvent.source.cumulative && event.source.cumulative && event.granularity === 'session') ||
              (oldEvent.status === 'partial' && event.status === 'partial')) && monotonicObserved(oldEvent, event));
          if (finalized || newer) { phase(() => update.run(JSON.stringify(event), fingerprint, sourceId, generation, event.id)); counts.updated += 1; }
          else if ((oldEvent.status === 'final' && event.status === 'partial' && attributionSame(oldEvent,event)) ||
            (oldEvent.revision !== null && event.revision !== null && BigInt(event.revision) < BigInt(oldEvent.revision) && attributionSame(oldEvent,event))) {
            counts.duplicates += 1;
          } else {
            phase(() => conflict.run(event.id, fingerprint, sourceId, now)); counts.conflicts += 1;
          }
        }
      }
      phase(() => sighting.run(event.id, sourceId));
      seen.add(event.id);
    }
    requireValue(phase(() => query('SELECT COUNT(*) AS n FROM records').get()).n <= config.maxEvents,
      'USAGE_LEDGER_LIMIT', 'The usage ledger reached its configured event bound; no import checkpoint was committed.');
    const transient = new Set(['INCOMPLETE_TAIL', 'PARTIAL_JSON', 'SOURCE_PARTIAL_RECORD', 'PARTIAL_USAGE',
      'TOKEN_COVERAGE_INCOMPLETE', 'MODEL_UNAVAILABLE', 'TIMESTAMP_UNAVAILABLE', 'NO_USAGE_RECORDS',
      'SOURCE_COVERAGE_UNKNOWN', 'RECORD_LIMIT_REACHED']);
    const auditClosed = Boolean(continued && parsed.checkpoint?.audit?.closed === true);
    const priorReasons = (old?.persistentReasons || []).filter(code => code !== 'AUDIT_SESSION_NOT_CLOSED' || !auditClosed);
    const persistent = codeList([...priorReasons,
      ...codeList([...(parsed.coverage?.reasons || []), ...(parsed.diagnostics || [])]).filter(code => !transient.has(code)),
      ...(old && !continued ? [old.configHash === sourceConfigHash ? 'SOURCE_ROTATED_OR_REWRITTEN' : 'SOURCE_CONFIG_CHANGED'] : [])]);
    const coverage = cleanCoverage(parsed, [...persistent,
      ...(offset + consumed < snapshot.size ? ['SOURCE_PARTIAL_RECORD'] : []),
      ...(counts.conflicts > 0 ? ['CONFLICTING_USAGE_RECORDS'] : [])]);
    if (coverage.reasons.includes('PARTIAL_USAGE')) {
      const unresolved = phase(() => query("SELECT COUNT(*) AS n FROM sightings s JOIN records r ON r.id=s.event_id LEFT JOIN conflicts c ON c.event_id=r.id WHERE s.source_id=? AND (json_extract(r.json,'$.status')<>'final' OR c.event_id IS NOT NULL)").get(sourceId)).n;
      if (unresolved === 0 && parsed.events.length > 0) {
        coverage.reasons = coverage.reasons.filter(code => code !== 'PARTIAL_USAGE');
        coverage.complete = coverage.reasons.length === 0;
      }
    }
    const next = { id: sourceId, adapter: source.adapter, adapterVersion: usageAdapterVersion(source.adapter), byteCheckpointVersion: 1,
      scopeId: source.scopeId, configHash: sourceConfigHash,
      identity: snapshot.identity, generation, offset: offset + consumed, prefixSha256: sha(snapshot.data.subarray(0, offset + consumed)),
      snapshotSha256: snapshot.sha256, observedBytes: snapshot.size, parserCheckpoint: sanitizeCheckpoint(parsed.checkpoint),
      importedAt: now, checkedAt: now, coverage, persistentReasons: persistent };
    phase(() => query('INSERT INTO sources(id,json) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json').run(sourceId, JSON.stringify(next)));
    const pageSize = phase(() => query('PRAGMA page_size').get()).page_size;
    const pageCount = phase(() => query('PRAGMA page_count').get()).page_count;
    requireValue(pageSize * pageCount <= config.maxLedgerBytes, 'USAGE_LEDGER_LIMIT', 'The usage ledger reached its byte bound; no import checkpoint was committed.');
    inspectStorage(config, { operationContext });
    const result = { ok: true, sourceId, status: coverage.complete ? 'imported' : 'partial', ...counts,
      parsedBytes: consumed, observedSourceBytes: snapshot.size, coverage,
      checkpoint: { offset: next.offset, sha256: snapshot.sha256 } };
    commit(result);
    return result;
  } catch (error) {
    failed = true;
    if (transaction) { try { db.exec('ROLLBACK'); transaction = false; } catch { /* Original failure remains authoritative. */ } }
    throw error;
  } finally {
    try { db.close(); }
    catch (error) {
      if (!failed) {
        if (committedResult) throw new ShiftError('USAGE_IMPORT_CLOSE_FAILED', USAGE_IMPORT_CLOSE_MESSAGE, {
          committed: true, closed: false, result: committedResult,
          causeCode: typeof error?.code === 'string' && IMPORT_CAUSE_CODE.test(error.code) ? error.code : 'IO_ERROR',
          retryOperation: false,
        });
        throw error;
      }
    }
  }
}

function sourceViews(config, stored) {
  const byId = new Map(stored.map(item => [item.id, item]));
  const ids = [...new Set([...config.sources.map(item => item.id), ...byId.keys()])];
  return ids.map(id => {
    const declaration = config.sources.find(item => item.id === id);
    const item = byId.get(id);
    const configChanged = item && declaration && item.configHash !== sha(canonical({ ...declaration, allowedRoots: config.roots }));
    const versionChanged = item && storedAdapterVersion(item) !== usageAdapterVersion(declaration?.adapter ?? item.adapter);
    const coverage = item?.coverage ?? { complete: false, reasons: ['SOURCE_NOT_IMPORTED'], observedRecords: null, acceptedRecords: null };
    const reasons = codeList([...coverage.reasons, ...(configChanged ? ['SOURCE_CONFIG_CHANGED'] : []),
      ...(versionChanged ? ['SOURCE_ADAPTER_VERSION_CHANGED'] : []), ...(!declaration ? ['SOURCE_NO_LONGER_CONFIGURED'] : [])]);
    return { id, adapter: declaration?.adapter ?? item?.adapter ?? null, configured: Boolean(declaration),
      lastImportedAt: item?.importedAt ?? null, lastCheckedAt: item?.checkedAt ?? item?.importedAt ?? null, observedBytes: item?.observedBytes ?? null,
      checkpoint: item ? { offset: item.offset, sha256: item.snapshotSha256 } : null,
      coverage: { ...coverage, complete: coverage.complete && reasons.length === 0, reasons } };
  });
}

function readAll(profile, config = validateUsageProfile(profile), operationContext) {
  usageBudget(operationContext);
  if (!config) return { config: null, initialized: false, events: [], sources: [],
    conflicted: new Set(), coverage: { complete: false, reasons: ['USAGE_NOT_CONFIGURED'] } };
  const db = openLedger(config, { operationContext });
  if (!db) return { config, initialized: false, events: [], sources: sourceViews(config, []),
    conflicted: new Set(), coverage: { complete: false, reasons: ['LEDGER_NOT_INITIALIZED'] } };
  const read = invoke => usagePhase(operationContext, invoke);
  const query = sql => read(() => db.prepare(sql));
  let state, failed = false;
  try {
    // One deferred read transaction binds count, records, checkpoints and conflicts.
    read(() => db.exec('BEGIN'));
    const count = read(() => query('SELECT COUNT(*) AS n FROM records').get()).n;
    requireValue(count <= config.maxEvents, 'USAGE_LEDGER_LIMIT', 'The usage ledger exceeds the configured read bound.');
    const records = read(() => query('SELECT json FROM records ORDER BY id').all());
    const events = read(() => records.map(row => metricSchemaView(JSON.parse(row.json))));
    const stored = read(() => query('SELECT json FROM sources ORDER BY id').all());
    const sources = read(() => sourceViews(config, stored.map(row => JSON.parse(row.json))));
    const conflicts = read(() => query('SELECT DISTINCT event_id FROM conflicts').all());
    const conflicted = new Set(conflicts.map(row => row.event_id));
    state = { config, initialized: true, events, sources, conflicted };
    read(() => db.exec('COMMIT'));
  } catch (error) { failed = true; throw error; }
  finally { closeUsageResource(() => db.close(), failed); }
  usageBudget(operationContext);
  return state;
}

function validateUsageViewFilters(profile, filters) {
  requireValue(filters && typeof filters === 'object' && !Array.isArray(filters) && Object.keys(filters).every(key => FILTER_KEYS.includes(key)),
    'USAGE_FILTER_INVALID', 'Usage filters contain an unsupported field.');
  for (const key of META_KEYS) if (filters[key] !== undefined) {
    if (key === 'role') safeRole(filters[key], { nullable: false });
    else safeId(filters[key], { nullable: false });
  }
  if (Object.hasOwn(filters, 'quality')) validateUsageQuality(filters.quality);
  for (const key of ['from', 'to']) if (filters[key] !== undefined) requireValue(utc(filters[key]), 'USAGE_FILTER_INVALID', 'Usage periods require ISO timestamps.');
  if (filters.from && filters.to) requireValue(Date.parse(filters.from) < Date.parse(filters.to), 'USAGE_FILTER_INVALID', 'Usage period must have a positive interval.');
  requireValue(filters.projectId === undefined || filters.projectId === profile.projectId, 'USAGE_PROJECT_MISMATCH', 'The selected project is the only usage authority.');
}

function usageViewPagination(config, filters) {
  const cap = config?.maxEvents ?? LIMITS.events;
  const limit = boundedInteger(filters.limit, cap, 1, cap, 'limit');
  const offset = boundedInteger(filters.offset, 0, 0, Number.MAX_SAFE_INTEGER, 'offset');
  return { limit, offset };
}

function projectUsageView(profile, state, filters, { limit, offset }) {
  const granularities = new Map();
  for (const event of state.events) if (event.overlapKey) {
    if (!granularities.has(event.overlapKey)) granularities.set(event.overlapKey, new Set());
    granularities.get(event.overlapKey).add(event.granularity);
  }
  const overlap = new Set([...granularities.entries()].filter(([, values]) => values.size > 1).map(([key]) => key));
  let excludedRecords = 0, unknownFilterRecords = 0, unplacedTimeRecords = 0;
  let aggregateTimeUnknown = false;
  const matching = [];
  for (const event of state.events) {
    if (state.conflicted.has(event.id) || overlap.has(event.overlapKey)) { excludedRecords += 1; continue; }
    let match = true, unknown = false, aggregateTimeScope = false;
    for (const key of META_KEYS) if (filters[key] !== undefined && event[key] !== filters[key]) {
      if (event[key] === null) unknown = true;
      else match = false;
    }
    if (!matchesUsageQuality(event, filters.quality)) match = false;
    if (filters.from || filters.to) {
      // An aggregate timestamp does not locate every request inside it.
      aggregateTimeScope = match && ['session', 'turn'].includes(event.granularity);
      if (aggregateTimeScope && !unknown) aggregateTimeUnknown = true;
      if (!event.timestamp) unknown = true;
      else if ((filters.from && Date.parse(event.timestamp) < Date.parse(filters.from)) ||
        (filters.to && Date.parse(event.timestamp) >= Date.parse(filters.to))) match = false;
    }
    // Unknown fields cannot expand a scope excluded by another definite filter.
    if (unknown && (match || aggregateTimeScope)) unknownFilterRecords += 1;
    if (match && !event.timestamp && (filters.from || filters.to)) unplacedTimeRecords += 1;
    if (match && !unknown) matching.push(event);
  }
  matching.sort((a, b) => (a.timestamp || '').localeCompare(b.timestamp || '') || a.id.localeCompare(b.id));
  const records = matching.slice(offset, offset + limit);
  const nextOffset = offset + records.length < matching.length ? offset + records.length : null;
  const reasons = codeList([...(state.coverage?.reasons || []), ...state.sources.flatMap(item => item.coverage.reasons || []),
    ...(state.sources.length === 0 ? ['NO_CONFIGURED_SOURCES'] : []),
    ...(state.conflicted.size ? ['CONFLICTING_USAGE_RECORDS'] : []),
    ...(overlap.size ? ['OVERLAPPING_USAGE_GRANULARITIES'] : []),
    ...(matching.some(item => item.status !== 'final') ? ['PARTIAL_USAGE_RECORDS'] : []),
    ...(matching.some(item => item.metrics.inputTokens.value === null || item.metrics.outputTokens.value === null) ? ['TOKEN_COVERAGE_INCOMPLETE'] : []),
    ...(matching.some(item => !item.timestamp) ? ['TIMESTAMP_UNAVAILABLE'] : []),
    ...(matching.some(item => !item.model) ? ['MODEL_UNAVAILABLE'] : []),
    ...(unknownFilterRecords ? ['FILTER_ATTRIBUTION_UNKNOWN'] : []),
    ...(aggregateTimeUnknown ? ['AGGREGATE_TIME_NOT_REQUEST_TIME'] : []),
    ...(nextOffset !== null || offset > 0 ? ['PAGINATED_RESULT'] : [])]);
  return { schemaVersion: 1, projectId: profile.projectId, initialized: state.initialized, records, sources: state.sources,
    coverage: { complete: state.initialized && reasons.length === 0 && state.sources.every(item => item.coverage.complete), reasons },
    totalRecords: state.events.length, matchedRecords: matching.length, excludedRecords, conflicts: state.conflicted.size,
    unknownFilterRecords, unplacedTimeRecords, offset, nextOffset };
}

/** Read-only: never initializes a project, directory, database, cursor or detail file. */
export function readUsage(profile, filters = {}, { operationContext } = {}) {
  usageBudget(operationContext);
  validateUsageViewFilters(profile, filters);
  const state = readAll(profile, undefined, operationContext);
  return usagePhase(operationContext, () => projectUsageView(profile, state, filters, usageViewPagination(state.config, filters)));
}

/** Read-only batch: all views project one materialized readAll transaction state. */
export function readUsageViews(profile, filterSets, { operationContext } = {}) {
  usageBudget(operationContext);
  requireValue(Array.isArray(filterSets) && filterSets.length >= 1 && filterSets.length <= 16,
    'USAGE_VIEW_BATCH_INVALID', 'Select between 1 and 16 usage view filters.');
  for (let index = 0; index < filterSets.length; index++) {
    requireValue(Object.hasOwn(filterSets, index),
      'USAGE_VIEW_BATCH_INVALID', 'Usage view filters must be a dense array.');
    validateUsageViewFilters(profile, filterSets[index]);
  }
  const config = validateUsageProfile(profile);
  const pages = filterSets.map(filters => usageViewPagination(config, filters));
  const state = readAll(profile, config, operationContext);
  return usagePhase(operationContext, () => filterSets.map((filters, index) => projectUsageView(profile, state, filters, pages[index])));
}

export function usageStatus(profile, runtime = {}) {
  const result = readUsage(profile, {}, runtime);
  const { records, ...status } = result;
  return { ...status, observedRecords: records.length };
}
