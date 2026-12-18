import { createHash } from 'node:crypto';
import { countString, emptyMetrics, metric, METRIC_KEYS } from './usage-normalize.mjs';
import { normalizeUsageTime } from './usage-time.mjs';
import { normalizeUsageRole } from './usage-role.mjs';

// Closed producer receipts are evidence about the stated observer scope only.
// They do not prove external completeness, model usage or independent authority.
export const PILOT_RECEIPT_ADAPTER = 'shift-pilot-receipt';
export const PILOT_RECEIPT_VERSION = '1';
export const PILOT_SDK_FRAME_MEASUREMENT = 'Official transport objects; UTF-8 JSON.stringify plus LF. SDK result and JSON-RPC envelope sizes are separate.';
const MAX_BYTES = 1024 * 1024;
const MAX_ROWS = 1024;
const MAX_EVENTS = 4096;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/;
const SHA = /^[a-f0-9]{64}$/;
const REV = /^[a-f0-9]{40}$/;
const PHASES = new Set(['development', 'qa', 'testing', 'coordination', 'recovery', 'context-recovery', 'unclassified', 'unknown']);
const KINDS = new Set(['sdk', 'packaged', 'lifecycle', 'invocation', 'refusal-detail']);
export const PILOT_RAW_COUNTER_KEYS = Object.freeze([
  'calls', 'cliCount', 'connections', 'cataloguePages', 'cataloguedTools',
  'maximumNeutralResultBytes', 'maximumActualSdkResultBytes', 'maximumCliBytes',
  'maximumActualCatalogueBytes', 'maximumDecodedIncomingFrameBytes', 'maximumDecodedOutgoingFrameBytes',
  'observedNeutralResultBytes', 'observedSdkResultBytes', 'observedResultFrameBytes',
  'observedCliOutputBytes', 'nonzeroCliExits',
  'fixtureAuthorities', 'taskCreates', 'taskClaims', 'roleJoins', 'renewals', 'reassignments', 'taskStarts',
  'payloadStarts', 'launchGrants', 'payloadEntries', 'payloadExits', 'coordinatorReassignments',
  'continuedSuccessorJoins', 'renewalCommits', 'artifactBytes', 'compactOutputCapBytes',
  'capturedMaximumCliBytes', 'unmeasuredCliCalls',
  'qualifierDurationMs', 'qualifierStdoutBytes', 'qualifierStderrBytes', 'qualifierExitCode',
  'reportedPayloadStarts', 'proofFiles', 'proofBytes',
]);
// The storage layer may use this closed allowlist; no source paths, errors, payloads,
// role instructions, task descriptions or provider logs belong to this metadata.
export const PILOT_RECEIPT_FIELD_TYPES = Object.freeze({
  kind: 'id', component: 'id', sha256: 'sha256', bytes: 'count',
  producerSchemaVersion: 'count', producerStatus: 'id', version: 'id',
  inputSha256: 'sha256', revision: 'revision', tree: 'revision',
  observationKey: 'sha256', openedAt: 'time', closedAt: 'time',
  nativeRunId: 'id', nativeTaskId: 'id', nativeAttemptId: 'id',
  siblingSdkSha256: 'sha256', siblingSdkBytes: 'count',
  byteScope: 'id', rowIndex: 'count', operation: 'id', outcome: 'id',
  proofSha256: 'sha256', artifactSha256: 'sha256', invocationMarker: 'id',
  parentReceiptSha256: 'sha256', fixtureCreated: 'boolean', refusalPhase: 'id',
});

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const safeId = value => typeof value === 'string' && ID.test(value) ? value : null;
const sha = value => typeof value === 'string' && SHA.test(value.toLowerCase()) ? value.toLowerCase() : null;
const revision = value => typeof value === 'string' && REV.test(value.toLowerCase()) ? value.toLowerCase() : null;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const digestText = text => createHash('sha256').update(text, 'utf8').digest('hex');
const fail = code => { throw Object.assign(new Error(code), { code }); };
const requireValue = (value, code) => value === null || value === undefined || value === false ? fail(code) : value;
const count = value => requireValue(countString(value), 'PILOT_COUNTER_INVALID');
const integer = (value, max = MAX_ROWS) => {
  const result = count(value);
  if (BigInt(result) > BigInt(max)) fail('PILOT_RECEIPT_LIMIT');
  return result;
};
const exactTime = value => requireValue(normalizeUsageTime(value), 'PILOT_TIMESTAMP_INVALID');
const exactId = value => requireValue(safeId(value), 'PILOT_ID_INVALID');
const exactSha = value => requireValue(sha(value), 'PILOT_HASH_INVALID');
const exactRevision = value => requireValue(revision(value), 'PILOT_REVISION_INVALID');
const sum = values => count(values.reduce((total, value) => total + BigInt(value), 0n));
const maximum = values => values.reduce((max, value) => BigInt(value) > BigInt(max) ? value : max, '0');
const same = (left, right) => { if (left !== right) fail('PILOT_COUNTER_INCONSISTENT'); };
const table = value => {
  if (!Array.isArray(value) || value.length > MAX_ROWS) fail('PILOT_TABLE_INVALID');
  return value;
};
const optionalCount = (record, key, output, as = key) => {
  if (Object.hasOwn(record, key)) output[as] = count(record[key]);
};
const pins = record => ({
  version: exactId(record.version),
  revision: exactRevision(record.source?.revision ?? record.revision),
  tree: exactRevision(record.source?.tree ?? record.tree),
});

function result(events, reasons = [], consumedBytes = 0, accepted = events.length > 0) {
  const unique = [...new Set(reasons)].sort();
  return {
    events, diagnostics: unique.map(code => ({ code, count: 1 })),
    coverage: { complete: unique.length === 0, reasons: unique, observedRecords: 1, acceptedRecords: accepted ? 1 : 0 },
    consumedBytes, incompleteTail: false, checkpoint: null,
  };
}

function detectKind(record) {
  if (object(record.measurements) && Object.hasOwn(record, 'frameMeasurement')) return 'sdk';
  if (object(record.fixtureConstruction) && record.phase === 'packaged') return 'packaged';
  if (object(record.ordinaryCompactOutput)) return 'lifecycle';
  if (Object.hasOwn(record, 'marker') && Object.hasOwn(record, 'startedAt')) return 'invocation';
  if (record.status === 'refused-before-side-effects' && record.phase === 'binding-unchecked') return 'refusal-detail';
  fail('PILOT_RECEIPT_SCHEMA_UNSUPPORTED');
}

function stateFor(record, config) {
  if (!object(record) || !object(config)) fail('PILOT_RECEIPT_SCHEMA_UNSUPPORTED');
  if (config.adapter !== undefined && config.adapter !== PILOT_RECEIPT_ADAPTER) fail('ADAPTER_UNSUPPORTED');
  if (config.format !== undefined && config.format !== 'json') fail('PILOT_JSON_REQUIRED');
  const projectId = requireValue(safeId(config.projectId), 'SOURCE_IDENTITY_REQUIRED');
  const scopeId = requireValue(safeId(config.scopeId), 'SOURCE_IDENTITY_REQUIRED');
  const sourceId = safeId(config.sourceId ?? config.id);
  if ((config.sourceId !== undefined || config.id !== undefined) && !sourceId) fail('SOURCE_IDENTITY_REQUIRED');
  const mode = config.mode ?? 'session';
  if (!['session', 'request'].includes(mode)) fail('PILOT_MODE_UNSUPPORTED');
  const kind = detectKind(record);
  if (config.kind !== undefined && (!KINDS.has(config.kind) || config.kind !== kind)) fail('PILOT_KIND_MISMATCH');
  const bytes = count(config.receiptBytes);
  if (BigInt(bytes) < 1n || BigInt(bytes) > BigInt(MAX_BYTES)) fail('PILOT_RECEIPT_LIMIT');
  const receipt = { kind, sha256: exactSha(config.receiptSha256), bytes };
  const requestedRecords = config.maxRecords === undefined ? String(MAX_EVENTS) : count(config.maxRecords);
  const maxRecords = BigInt(requestedRecords) > BigInt(MAX_EVENTS) ? MAX_EVENTS : Number(requestedRecords);
  if (maxRecords < 1) fail('PILOT_EVENT_LIMIT');
  const context = object(config.context) ? config.context : {};
  const reasons = context.role !== undefined && context.role !== null && normalizeUsageRole(context.role) === null ? ['ROLE_INVALID'] : [];
  return { kind, projectId, scopeId, sourceId, mode, receipt, config, context, reasons, events: [], maxRecords };
}

function emit(state, component, observationKey, timestamp, rawUsage, known = {}, more = {}, rowIndex = null) {
  if (state.events.length >= state.maxRecords) fail('PILOT_EVENT_LIMIT');
  for (const [key, value] of Object.entries(rawUsage)) {
    if (!PILOT_RAW_COUNTER_KEYS.includes(key) || countString(value) === null) fail('PILOT_COUNTER_INVALID');
  }
  const metrics = emptyMetrics('NOT_CAPTURED_BY_PILOT_RECEIPT');
  for (const [key, value] of Object.entries(known)) {
    if (!Object.hasOwn(metrics, key)) fail('PILOT_METRIC_UNAVAILABLE');
    metrics[key] = metric(count(value));
  }
  const { projectId, scopeId, sourceId, context } = state;
  const granularity = rowIndex === null ? 'session' : 'request';
  // Table position proves a distinct call, but the receipt's closing clock is
  // not that call's execution time. Keep that distinction visible to capture.
  const rowHasUnknownTime = rowIndex !== null && ['sdk-mcp', 'sdk-cli', 'lifecycle-cli'].includes(component);
  const requestId = 'pilot-receipt:' + hash([observationKey, component, rowIndex]);
  const receipt = {
    ...state.receipt, component, observationKey, ...more,
    ...(rowIndex === null ? {} : { rowIndex: String(rowIndex) }),
  };
  state.events.push({
    schemaVersion: 1, id: hash([projectId, 'shift', requestId]),
    projectId, provider: 'shift', model: null, serviceTier: null,
    client: safeId(context.client) || PILOT_RECEIPT_ADAPTER,
    agentId: safeId(context.agentId), sessionId: safeId(context.sessionId),
    role: normalizeUsageRole(context.role), taskId: safeId(context.taskId), runId: safeId(context.runId),
    attemptId: safeId(context.attemptId), machineId: safeId(context.machineId),
    timestamp: rowHasUnknownTime ? null : timestamp, observedAt: timestamp,
    phase: PHASES.has(context.phase) ? context.phase : 'unknown',
    granularity, overlapKey: hash([projectId, 'shift', observationKey, component]),
    status: timestamp ? 'final' : 'partial', revision: null, metrics, rawUsage,
    source: {
      adapter: PILOT_RECEIPT_ADAPTER, version: PILOT_RECEIPT_VERSION, scopeId,
      requestId, sourceId, schema: 'shift/pilot-closed-receipt-v1',
      scope: 'pilot-receipt-' + component, cumulative: false, receipt,
    },
  });
}

function sdk(record, state) {
  if (record.schemaVersion !== 1 || record.status !== 'passed' || record.cleanClose !== true ||
      record.era !== 'modern' || record.frameMeasurement !== PILOT_SDK_FRAME_MEASUREMENT)
    fail('PILOT_SDK_SCHEMA_UNSUPPORTED');
  const timestamp = exactTime(record.atUtc);
  const inputSha256 = exactSha(record.inputSha256);
  const meta = { ...pins(record), producerSchemaVersion: '1', producerStatus: 'passed', inputSha256 };
  const observationKey = hash(['pilot-sdk-v1', inputSha256, timestamp]);
  const calls = integer(record.calls), cliCount = integer(record.cliCount);
  const toolNames = table(record.toolNames).map(exactId);
  if (new Set(toolNames).size !== toolNames.length) fail('PILOT_CATALOGUE_INVALID');
  const toolRows = table(record.measurements.toolResults).map(row => {
    if (!object(row)) fail('PILOT_TABLE_INVALID');
    const name = exactId(row.name), session = exactId(row.session);
    if (!toolNames.includes(name)) fail('PILOT_CATALOGUE_INVALID');
    const neutral = count(row.neutral), body = count(row.result), frame = count(row.frame);
    if (BigInt(neutral) > BigInt(body) || BigInt(body) > BigInt(frame)) fail('PILOT_COUNTER_INCONSISTENT');
    return { name, session, neutral, body, frame };
  });
  const cliRows = table(record.measurements.cliResults).map(row => {
    if (!object(row)) fail('PILOT_TABLE_INVALID');
    if (!Number.isSafeInteger(row.exitCode) || row.exitCode < -2147483648 || row.exitCode > 2147483647)
      fail('PILOT_EXIT_CODE_INVALID');
    return { label: exactId(row.label), bytes: count(row.bytes), nonzero: row.exitCode === 0 ? '0' : '1' };
  });
  same(calls, String(toolRows.length));
  same(cliCount, String(cliRows.length));
  const m = record.measurements;
  const maximumNeutralResultBytes = count(m.maximumNeutralResultBytes);
  const maximumActualSdkResultBytes = count(m.maximumActualSdkResultBytes);
  const maximumCliBytes = count(m.maximumCliBytes);
  const maximumDecodedIncomingFrameBytes = count(m.maximumDecodedIncomingFrameBytes);
  const maximumActualCatalogueBytes = count(m.maximumActualCatalogueBytes);
  same(maximumNeutralResultBytes, maximum(toolRows.map(row => row.neutral)));
  same(maximumActualSdkResultBytes, maximum(toolRows.map(row => row.body)));
  same(maximumCliBytes, maximum(cliRows.map(row => row.bytes)));
  if (BigInt(maximumDecodedIncomingFrameBytes) < BigInt(maximum(toolRows.map(row => row.frame))) ||
      BigInt(maximumDecodedIncomingFrameBytes) < BigInt(maximumActualCatalogueBytes))
    fail('PILOT_COUNTER_INCONSISTENT');
  const mcpRaw = {
    calls, connections: integer(record.connections), cataloguePages: integer(record.cataloguePages),
    cataloguedTools: String(toolNames.length),
    maximumNeutralResultBytes, maximumActualSdkResultBytes,
    maximumActualCatalogueBytes,
    maximumDecodedIncomingFrameBytes,
    maximumDecodedOutgoingFrameBytes: count(m.maximumDecodedOutgoingFrameBytes),
    observedNeutralResultBytes: sum(toolRows.map(row => row.neutral)),
    observedSdkResultBytes: sum(toolRows.map(row => row.body)),
    observedResultFrameBytes: sum(toolRows.map(row => row.frame)),
  };
  const cliRaw = { cliCount, maximumCliBytes,
    observedCliOutputBytes: sum(cliRows.map(row => row.bytes)),
    nonzeroCliExits: sum(cliRows.map(row => row.nonzero)) };
  if (state.mode === 'session') {
    emit(state, 'sdk-mcp', observationKey, timestamp, mcpRaw,
      { serviceRequests: calls, mcpSdkResultBytes: mcpRaw.observedSdkResultBytes },
      { ...meta, byteScope: 'mcp-sdk-call-tool-result-utf8-json' });
    emit(state, 'sdk-cli', observationKey, timestamp, cliRaw,
      { cliCalls: cliCount, cliOutputBytes: cliRaw.observedCliOutputBytes },
      { ...meta, byteScope: 'cli-stdout-utf8' });
  } else {
    toolRows.forEach((row, index) => emit(state, 'sdk-mcp', observationKey, timestamp,
      { calls: '1', observedNeutralResultBytes: row.neutral, observedSdkResultBytes: row.body, observedResultFrameBytes: row.frame },
      { serviceRequests: '1', mcpSdkResultBytes: row.body },
      { ...meta, byteScope: 'mcp-sdk-call-tool-result-utf8-json', operation: row.name }, index));
    cliRows.forEach((row, index) => emit(state, 'sdk-cli', observationKey, timestamp,
      { cliCount: '1', observedCliOutputBytes: row.bytes, nonzeroCliExits: row.nonzero },
      { cliCalls: '1', cliOutputBytes: row.bytes },
      { ...meta, byteScope: 'cli-stdout-utf8', operation: row.label,
        outcome: row.nonzero === '1' ? 'nonzero-exit' : 'zero-exit' }, index));
  }
}

function packaged(record, state) {
  if (record.schemaVersion !== 1 || record.status !== 'passed' || record.phase !== 'packaged')
    fail('PILOT_PACKAGED_SCHEMA_UNSUPPORTED');
  const timestamp = exactTime(record.atUtc), inputSha256 = exactSha(record.inputSha256);
  const sibling = record.observation?.session;
  if (!object(sibling)) fail('PILOT_SDK_SIBLING_BINDING_REQUIRED');
  const raw = {};
  for (const key of ['authorities', 'taskCreates', 'taskClaims', 'roleJoins', 'renewals', 'reassignments', 'taskStarts'])
    raw[key === 'authorities' ? 'fixtureAuthorities' : key] = count(record.fixtureConstruction[key]);
  emit(state, 'fixture-setup', hash(['pilot-packaged-v1', inputSha256, timestamp]), timestamp, raw, {}, {
    ...pins(record), producerSchemaVersion: '1', producerStatus: 'passed', inputSha256,
    siblingSdkSha256: exactSha(sibling.sha256), siblingSdkBytes: count(sibling.bytes),
  });
  // The sibling session is only referenced, never counted by this wrapper.
}

function lifecycle(record, state) {
  if (record.schemaVersion !== 1 || record.status !== 'passed') fail('PILOT_LIFECYCLE_SCHEMA_UNSUPPORTED');
  const timestamp = exactTime(record.at);
  const nativeRunId = exactId(record.runId), nativeTaskId = exactId(record.taskId), nativeAttemptId = exactId(record.attemptId);
  const bindingSha256 = exactSha(record.bindingSha256);
  const meta = { ...pins(record), producerSchemaVersion: '1', producerStatus: 'passed',
    nativeRunId, nativeTaskId, nativeAttemptId };
  const observationKey = hash(['pilot-lifecycle-v1', bindingSha256, nativeRunId, nativeAttemptId]);
  const output = record.ordinaryCompactOutput;
  const calls = integer(output.calls), unmeasured = integer(output.unmeasured);
  if (unmeasured !== '0') fail('PILOT_CLI_MEASUREMENT_INCOMPLETE');
  if (!Array.isArray(record.explicitDetailedOutputs) || record.explicitDetailedOutputs.length !== 0)
    fail('PILOT_DETAILED_OUTPUTS_UNSUPPORTED');
  const cap = count(output.capUtf8Bytes);
  const rows = table(output.measurements).map(row => {
    if (!object(row) || typeof row.verb !== 'string' || !/^[a-z][a-z-]{0,31} [a-z][a-z-]{0,31}$/.test(row.verb))
      fail('PILOT_TABLE_INVALID');
    const bytes = count(row.stdoutUtf8Bytes);
    if (BigInt(bytes) > BigInt(cap)) fail('PILOT_OUTPUT_CAP_EXCEEDED');
    return { label: exactId(row.label), bytes };
  });
  same(calls, String(rows.length));
  const capturedMaximumCliBytes = count(output.capturedMaximumUtf8Bytes);
  same(capturedMaximumCliBytes, maximum(rows.map(row => row.bytes)));
  const total = sum(rows.map(row => row.bytes));
  if (state.mode === 'session') {
    emit(state, 'lifecycle-cli', observationKey, timestamp,
      { cliCount: calls, observedCliOutputBytes: total, compactOutputCapBytes: cap,
        capturedMaximumCliBytes, unmeasuredCliCalls: unmeasured },
      { cliCalls: calls, cliOutputBytes: total }, { ...meta, byteScope: 'cli-ordinary-stdout-utf8' });
  } else rows.forEach((row, index) => emit(state, 'lifecycle-cli', observationKey, timestamp,
    { cliCount: '1', observedCliOutputBytes: row.bytes },
    { cliCalls: '1', cliOutputBytes: row.bytes },
    { ...meta, byteScope: 'cli-ordinary-stdout-utf8', operation: row.label }, index));
  const raw = {};
  for (const key of ['payloadStarts', 'launchGrants', 'payloadEntries', 'payloadExits',
    'coordinatorReassignments', 'continuedSuccessorJoins', 'renewalCommits'])
    optionalCount(record, key, raw);
  if (object(record.artifact)) {
    raw.artifactBytes = count(record.artifact.bytes);
    meta.artifactSha256 = exactSha(record.artifact.sha256);
  }
  if (object(record.proof)) {
    raw.proofFiles = count(record.proof.files);
    raw.proofBytes = count(record.proof.bytes);
    meta.proofSha256 = exactSha(record.proof.sha256);
  }
  emit(state, 'workload-starts', observationKey, timestamp, raw,
    raw.payloadStarts === undefined ? {} : { workloadStarts: raw.payloadStarts }, meta);
  // Native IDs are provenance only. Canonical project/task/run/attempt are context-bound.
  // launchGrants, entries/exits and CLI verbs never substitute for payloadStarts.
}

function invocation(record, state) {
  const openedAt = exactTime(record.startedAt), closedAt = exactTime(record.endedAt);
  if (openedAt > closedAt || record.signal !== null || !Number.isSafeInteger(record.status) ||
      record.status < 0 || record.status > 2147483647) fail('PILOT_INVOCATION_NOT_CLOSED');
  const marker = exactId(record.marker);
  const raw = {
    qualifierDurationMs: count(record.durationMs), qualifierStdoutBytes: count(record.stdoutBytes),
    qualifierStderrBytes: count(record.stderrBytes), qualifierExitCode: String(record.status),
  };
  const meta = { openedAt, closedAt, invocationMarker: marker,
    producerStatus: record.status === 0 ? 'zero-exit' : 'nonzero-exit',
    outcome: record.status === 0 ? 'zero-exit' : 'nonzero-exit' };
  if (object(record.result)) {
    optionalCount(record.result, 'payloadStarts', raw, 'reportedPayloadStarts');
    if (Object.hasOwn(record.result, 'runId')) meta.nativeRunId = exactId(record.result.runId);
    if (object(record.result.proof)) {
      raw.proofFiles = count(record.result.proof.files);
      raw.proofBytes = count(record.result.proof.bytes);
      meta.proofSha256 = exactSha(record.result.proof.sha256);
    }
  }
  emit(state, 'qualifier-invocation', hash(['pilot-invocation-v1', marker, openedAt]), closedAt, raw, {}, meta, 0);
  // Qualifier stdout/stderr and duration are observer evidence, not CLI payload bytes,
  // model calls, workload starts, or workload duration. No source effect is inferred.
}

function refusal(record, state) {
  if (record.status !== 'refused-before-side-effects' || record.phase !== 'binding-unchecked' ||
      record.fixtureCreated !== false || record.noAutomaticRetry !== true) fail('PILOT_REFUSAL_SCHEMA_UNSUPPORTED');
  const parentReceiptSha256 = sha(state.config.parentReceiptSha256);
  if (!parentReceiptSha256) fail('PILOT_REFUSAL_BINDING_REQUIRED');
  const timestamp = state.context.timestamp === undefined ? null : exactTime(state.context.timestamp);
  emit(state, 'refusal-evidence', hash(['pilot-refusal-v1', parentReceiptSha256]), timestamp, {}, {}, {
    parentReceiptSha256, producerStatus: 'refused-before-side-effects',
    outcome: 'refused-before-side-effects', refusalPhase: 'binding-unchecked', fixtureCreated: false,
  }, 0);
}

/** Parsed input requires the caller's exact original-file SHA and UTF-8 byte length.
 * Prefer parsePilotReceiptText, which computes and verifies both itself. */
export function adaptPilotReceipt(record, config = {}) {
  try {
    const state = stateFor(record, config);
    ({ sdk, packaged, lifecycle, invocation, 'refusal-detail': refusal })[state.kind](record, state);
    const reasons = [...state.reasons, ...(state.events.some(event => event.timestamp === null) ? ['PILOT_TIMESTAMP_UNAVAILABLE'] : [])];
    return result(state.events, reasons, Number(state.receipt.bytes), true);
  } catch (error) {
    return result([], [/^(?:PILOT_|SOURCE_|ADAPTER_)[A-Z0-9_]+$/.test(error?.code || '') ? error.code : 'PILOT_RECEIPT_INVALID']);
  }
}

/** Whole JSON files only: a copied receipt keeps the same semantic identities,
 * while its exact bytes remain bound in source.receipt. No I/O or model calls. */
export function parsePilotReceiptText(text, config = {}) {
  if (typeof text !== 'string' || !object(config)) return result([], ['PILOT_JSON_REQUIRED']);
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes === 0 || bytes > MAX_BYTES) return result([], ['PILOT_RECEIPT_LIMIT']);
  const receiptSha256 = digestText(text);
  if (config.receiptSha256 !== undefined && sha(config.receiptSha256) !== receiptSha256)
    return result([], ['PILOT_RECEIPT_HASH_MISMATCH']);
  if (config.receiptBytes !== undefined && countString(config.receiptBytes) !== String(bytes))
    return result([], ['PILOT_RECEIPT_SIZE_MISMATCH']);
  let record;
  try { record = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text); }
  catch { return result([], ['PILOT_JSON_INVALID']); }
  return adaptPilotReceipt(record, { ...config, receiptSha256, receiptBytes: bytes });
}

function windowEventValid(event) {
  if (!object(event) || event.source?.adapter !== PILOT_RECEIPT_ADAPTER ||
      !object(event.source.receipt) || !object(event.metrics) || !object(event.rawUsage) ||
      !sha(event.id) || !sha(event.overlapKey) || !safeId(event.projectId) ||
      event.provider !== 'shift' || (event.role !== null && normalizeUsageRole(event.role) !== event.role) ||
      !['request', 'session'].includes(event.granularity) ||
      !['final', 'partial'].includes(event.status)) return false;
  const receipt = event.source.receipt;
  if (!KINDS.has(receipt.kind) || !sha(receipt.sha256) || !sha(receipt.observationKey) ||
      !safeId(receipt.component)) return false;
  const validators = {
    id: value => safeId(value) === value,
    sha256: value => typeof value === 'string' && sha(value) === value,
    revision: value => typeof value === 'string' && revision(value) === value,
    count: value => typeof value === 'string' && countString(value) === value,
    time: value => typeof value === 'string' && normalizeUsageTime(value) === value,
    boolean: value => typeof value === 'boolean',
  };
  if (!Object.entries(receipt).every(([key, value]) => validators[PILOT_RECEIPT_FIELD_TYPES[key]]?.(value))) return false;
  if (typeof receipt.bytes !== 'string' || !countString(receipt.bytes) ||
      BigInt(receipt.bytes) < 1n || BigInt(receipt.bytes) > BigInt(MAX_BYTES)) return false;
  if (!Object.entries(event.rawUsage).every(([key, value]) =>
    PILOT_RAW_COUNTER_KEYS.includes(key) && typeof value === 'string' && countString(value) === value)) return false;
  if (Object.keys(event.metrics).length !== METRIC_KEYS.length) return false;
  if (!METRIC_KEYS.every(key => {
    const item = event.metrics[key];
    return object(item) && Object.keys(item).every(name => ['value', 'quality', 'reason'].includes(name)) &&
      (item.reason === undefined || safeId(item.reason) === item.reason) &&
      ((item.quality === 'unknown' && item.value === null) ||
       (item.quality === 'measured' && typeof item.value === 'string' && countString(item.value) === item.value));
  })) return false;
  return [event.timestamp, event.observedAt].every(value => value === null ||
    (typeof value === 'string' && normalizeUsageTime(value) === value));
}

function signature(event) {
  const receipt = Object.entries(event.source.receipt)
    .filter(([key]) => key !== 'sha256' && key !== 'bytes').sort(([a], [b]) => a.localeCompare(b));
  const metrics = Object.entries(event.metrics).sort(([a], [b]) => a.localeCompare(b));
  const raw = Object.entries(event.rawUsage).sort(([a], [b]) => a.localeCompare(b));
  return hash([event.projectId, event.taskId, event.runId, event.attemptId, event.agentId, event.sessionId, event.role, event.machineId, event.client,
    event.id, event.timestamp, event.status, event.granularity, event.overlapKey, metrics, raw, receipt]);
}

/** A success/failure qualifier window, bound to an explicitly declared receipt
 * set. It cannot discover omitted files or prove that declaration exhaustive.
 * At least one zero-exit and one nonzero-exit invocation must remain present. */
export function summarizePilotWindow(events, { requiredReceiptSha256s } = {}) {
  const reasons = new Set();
  const out = {
    valid: false, reasonCodes: [], basis: 'declared-closed-success-and-failure-receipts',
    receiptSha256s: [], records: 0, deduplicatedRecords: 0, invocationWindow: null,
    failedReceiptSha256s: [], sourceEffects: 'unknown',
    assumptions: [
      'The required receipt set is externally declared; omitted observations are not discoverable here.',
      'Producer receipts are bound evidence, not independently authenticated authority.',
      'A nonzero exit alone does not establish that no side effects occurred.',
      'Qualifier durations and gaps do not measure workload, model or agent-thinking time.',
    ],
  };
  const finish = () => { out.reasonCodes = [...reasons].sort(); out.valid = reasons.size === 0; return out; };
  if (!Array.isArray(requiredReceiptSha256s) || requiredReceiptSha256s.length === 0 || requiredReceiptSha256s.length > 256 ||
      requiredReceiptSha256s.some(value => sha(value) === null)) {
    reasons.add('PILOT_WINDOW_RECEIPT_SET_REQUIRED'); return finish();
  }
  const required = requiredReceiptSha256s.map(sha);
  if (new Set(required).size !== required.length) reasons.add('PILOT_WINDOW_DUPLICATE_RECEIPT_DECLARATION');
  if (!Array.isArray(events) || events.length > MAX_EVENTS) {
    reasons.add('PILOT_WINDOW_EVENT_LIMIT'); return finish();
  }
  const unique = new Map(), hashes = new Set(), overlaps = new Map();
  try {
    for (const event of events) {
      if (!windowEventValid(event)) {
        reasons.add('PILOT_WINDOW_EVENT_INVALID'); continue;
      }
      hashes.add(event.source.receipt.sha256);
      const old = unique.get(event.id);
      if (old) {
        if (signature(old) !== signature(event)) reasons.add('PILOT_WINDOW_CONFLICT');
        else out.deduplicatedRecords += 1;
      } else unique.set(event.id, event);
      const scopes = overlaps.get(event.overlapKey) || new Set();
      scopes.add(event.granularity); overlaps.set(event.overlapKey, scopes);
    }
  } catch { reasons.add('PILOT_WINDOW_EVENT_INVALID'); return finish(); }
  out.records = unique.size;
  out.receiptSha256s = [...hashes].sort();
  if (required.some(value => !hashes.has(value))) reasons.add('PILOT_WINDOW_RECEIPT_MISSING');
  if ([...hashes].some(value => !required.includes(value))) reasons.add('PILOT_WINDOW_UNEXPECTED_RECEIPT');
  if ([...overlaps.values()].some(value => value.size > 1)) reasons.add('PILOT_WINDOW_AGGREGATE_OVERLAP');
  const projects = new Set([...unique.values()].map(event => event.projectId));
  if (projects.size !== 1) reasons.add('PILOT_WINDOW_PROJECT_MISMATCH');
  const invocations = [...unique.values()].filter(event => event.source.receipt.kind === 'invocation');
  const validInvocations = [];
  for (const event of invocations) {
    const receipt = event.source.receipt, raw = event.rawUsage;
    const openedAt = normalizeUsageTime(receipt.openedAt), closedAt = normalizeUsageTime(receipt.closedAt);
    const duration = countString(raw.qualifierDurationMs), exit = countString(raw.qualifierExitCode);
    if (!openedAt || !closedAt || openedAt > closedAt || duration === null || exit === null || event.status !== 'final') {
      reasons.add('PILOT_WINDOW_INVOCATION_INVALID'); continue;
    }
    validInvocations.push({ openedAt, closedAt, duration, exit, sha256: receipt.sha256 });
  }
  validInvocations.sort((a, b) => a.openedAt.localeCompare(b.openedAt) || a.sha256.localeCompare(b.sha256));
  out.failedReceiptSha256s = validInvocations.filter(item => item.exit !== '0').map(item => item.sha256).sort();
  if (out.failedReceiptSha256s.length === 0) reasons.add('PILOT_WINDOW_FAILED_INVOCATION_MISSING');
  if (!validInvocations.some(item => item.exit === '0')) reasons.add('PILOT_WINDOW_SUCCESSFUL_INVOCATION_MISSING');
  if (validInvocations.some((item, index) => index > 0 && item.openedAt < validInvocations[index - 1].closedAt))
    reasons.add('PILOT_WINDOW_INVOCATION_INTERVAL_OVERLAP');
  for (const event of unique.values()) {
    const r = event.source.receipt;
    if (r.kind === 'refusal-detail' && !validInvocations.some(item => item.sha256 === r.parentReceiptSha256 && item.exit !== '0'))
      reasons.add('PILOT_WINDOW_REFUSAL_BINDING_MISMATCH');
    if (r.kind === 'packaged' && ![...unique.values()].some(sibling =>
      sibling.source.receipt.kind === 'sdk' && sibling.source.receipt.sha256 === r.siblingSdkSha256 &&
      sibling.source.receipt.bytes === r.siblingSdkBytes))
      reasons.add('PILOT_WINDOW_SDK_SIBLING_MISSING');
  }
  if (validInvocations.length) {
    const openedAt = validInvocations[0].openedAt;
    const closedAt = validInvocations.reduce((value, item) => item.closedAt > value ? item.closedAt : value, validInvocations[0].closedAt);
    const disjoint = !reasons.has('PILOT_WINDOW_INVOCATION_INTERVAL_OVERLAP');
    const duration = countString(validInvocations.reduce((value, item) => value + BigInt(item.duration), 0n));
    if (duration === null) reasons.add('PILOT_WINDOW_COUNTER_OVERFLOW');
    out.invocationWindow = {
      scope: 'qualifier-invocations-only', openedAt, closedAt,
      wallDurationMs: String(Date.parse(closedAt) - Date.parse(openedAt)),
      sumReportedDurationsMs: disjoint ? duration : null,
      invocations: String(validInvocations.length),
      nonzeroExitInvocations: String(out.failedReceiptSha256s.length),
      zeroExitInvocations: String(validInvocations.filter(item => item.exit === '0').length),
    };
  }
  return finish();
}
