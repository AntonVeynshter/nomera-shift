import { createHash } from 'node:crypto';
import { fail } from './errors.mjs';
import { projectScenarioUsage, SCENARIO_USAGE_ADAPTER } from './usage-scenario.mjs';
import { parsePilotReceiptText, PILOT_RECEIPT_ADAPTER } from './usage-pilot-receipts.mjs';
import { normalizeUsageTime as safeTime } from './usage-time.mjs';
import { normalizeUsageRole } from './usage-role.mjs';
import { countString, metric, normalizeUsage, emptyMetrics, METRIC_KEYS } from './usage-normalize.mjs';

export const ADAPTER_VERSION = '1';
// A change to one client mapping must not invalidate unrelated providers.
export const usageAdapterVersion = adapter => adapter === 'claude-code' ? '2' : ADAPTER_VERSION;
export const ADAPTERS = Object.freeze(['openai-api', 'anthropic-api', 'gemini-api', 'claude-code', 'claude-transcript', 'codex', 'estimated-usage', 'shift-audit', 'shift-sdk-receipt', SCENARIO_USAGE_ADAPTER, PILOT_RECEIPT_ADAPTER]);
const SDK_RECEIPT_FRAME_MEASUREMENT = 'Official transport onmessage/send objects, UTF-8 JSON.stringify plus newline. JSON-RPC overhead measured separately.';
const PHASES = new Set(['development', 'qa', 'testing', 'coordination', 'recovery', 'context-recovery', 'unclassified', 'unknown']);
const ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/;
const safeId = value => typeof value === 'string' && ID.test(value) ? value : null;
const safeTier = value => typeof value === 'string' && /^[a-z][a-z0-9._-]{0,63}$/.test(value) ? value : null;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const costString = value => {
  const text = typeof value === 'number' && Number.isFinite(value) && value >= 0 ? String(value) : value;
  return typeof text === 'string' && /^(0|[1-9][0-9]{0,20})(\.[0-9]{1,18})?$/.test(text) ? text : null;
};
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const numeric = value => countString(value) === null ? undefined : countString(value);

function sanitizedUsage(raw) {
  const clean = {};
  if (!isObject(raw)) return clean;
  for (const key of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) {
    const n = numeric(raw[key]);
    if (n !== undefined) clean[key] = n;
  }
  if (isObject(raw.cache_creation)) {
    const ttl = {};
    for (const key of ['ephemeral_5m_input_tokens', 'ephemeral_1h_input_tokens']) {
      const n = numeric(raw.cache_creation[key]);
      if (n !== undefined) ttl[key] = n;
    }
    if (Object.keys(ttl).length) clean.cache_creation = ttl;
  }
  return clean;
}

function initialCheckpoint(input) {
  const checkpoint = isObject(input) && input.schemaVersion === 1 ? input : {};
  const message = checkpoint.anthropicMessage;
  return {
    schemaVersion: 1,
    sessionId: safeId(checkpoint.sessionId),
    sessionStart: safeTime(checkpoint.sessionStart),
    model: safeId(checkpoint.model),
    mixedModels: checkpoint.mixedModels === true,
    turnId: safeId(checkpoint.turnId),
    forked: checkpoint.forked === true,
    ordinal: Number.isSafeInteger(checkpoint.ordinal) && checkpoint.ordinal >= 0 ? checkpoint.ordinal : 0,
    ...(isObject(checkpoint.audit) ? { audit: {
      started: checkpoint.audit.started === true, closed: checkpoint.audit.closed === true,
      lastMonotonicNs: countString(checkpoint.audit.lastMonotonicNs),
      ...Object.fromEntries(['toolCalls', 'toolResults', 'backendDispatches', 'backendResults', 'serviceRequests']
        .map(key => [key, countString(checkpoint.audit[key]) || '0'])),
    } } : {}),
    ...(isObject(message) && safeId(message.id) ? {
      anthropicMessage: { id: safeId(message.id), model: safeId(message.model), serviceTier: safeTier(message.serviceTier), usage: sanitizedUsage(message.usage) },
    } : {}),
  };
}

// Pure adapter. It neither reads files nor opens a network/model connection.
export function adaptUsageRecords(records, config = {}) {
  if (config.adapter === SCENARIO_USAGE_ADAPTER) return {
    ...projectScenarioUsage(records, { projectId: config.projectId, scopeId: config.scopeId, sourceId: config.sourceId || config.id, binding: config.context }),
    checkpoint: null,
  };
  if (config.adapter === PILOT_RECEIPT_ADAPTER) return { events: [],
    coverage: { complete: false, reasons: ['PILOT_ORIGINAL_TEXT_REQUIRED'], observedRecords: 0, acceptedRecords: 0 },
    diagnostics: [{ code: 'PILOT_ORIGINAL_TEXT_REQUIRED', count: 1 }], checkpoint: null };
  const diagnostics = new Map();
  const issue = code => diagnostics.set(code, (diagnostics.get(code) || 0) + 1);
  const timeOf = (...values) => {
    const candidate = values.find(value => value !== undefined && value !== null);
    if (candidate === undefined) return null;
    const normalized = safeTime(candidate);
    if (normalized === null) issue('TIMESTAMP_INVALID');
    return normalized;
  };
  const events = [];
  const checkpoint = initialCheckpoint(config.checkpoint);
  const context = isObject(config.context) ? config.context : {};
  const role = normalizeUsageRole(context.role);
  if (context.role !== undefined && context.role !== null && role === null) issue('ROLE_INVALID');
  const adapter = config.adapter;
  const sourceId = safeId(config.sourceId || config.id);
  const scopeId = safeId(config.scopeId);
  const projectId = safeId(config.projectId);
  const maxRecords = Math.min(100000, Math.max(1, Number.isSafeInteger(config.maxRecords) ? config.maxRecords : 100000));
  let observedRecords = 0;
  let acceptedRecords = 0;
  if (!ADAPTERS.includes(adapter)) issue('ADAPTER_UNSUPPORTED');
  if (!scopeId || !projectId) issue('SOURCE_IDENTITY_REQUIRED');
  if (!Array.isArray(records)) issue('RECORDS_ARRAY_REQUIRED');

  const observeModel = value => {
    const model = safeId(value);
    if (!model) return;
    if (checkpoint.model && checkpoint.model !== model) checkpoint.mixedModels = true;
    checkpoint.model = model;
  };
  const makeEvent = (provider, requestId, usage, options = {}) => {
    requestId = safeId(requestId);
    if (!requestId) { issue('REQUEST_ID_MISSING'); return; }
    const sessionId = safeId(options.sessionId) || checkpoint.sessionId || safeId(context.sessionId);
    if (safeId(context.sessionId) && sessionId && context.sessionId !== sessionId) {
      issue('SESSION_SCOPE_MISMATCH');
      return;
    }
    const normalized = options.numericEvidence || (options.estimatedUsage ? {
      metrics: emptyMetrics(), rawUsage: {}, warnings: [], schema: 'shift/visible-content-estimate-v1',
    } : normalizeUsage(provider, usage, { schema: options.schema }));
    if (options.estimatedUsage) {
      for (const key of ['inputTokens', 'outputTokens']) {
        normalized.metrics[key] = metric(options.estimatedUsage[key], 'estimated', 'VISIBLE_CONTENT_NOT_REPORTED');
        if (normalized.metrics[key].value !== null) normalized.rawUsage[key] = normalized.metrics[key].value;
      }
      const a = normalized.metrics.inputTokens.value, b = normalized.metrics.outputTokens.value;
      normalized.metrics.totalTokens = a !== null && b !== null ? metric(BigInt(a) + BigInt(b), 'estimated') : metric(null, 'unknown', 'MISSING_COMPONENT');
    }
    for (const warning of normalized.warnings) issue(warning);
    const granularity = options.granularity || 'request';
    const status = options.status || 'final';
    if (status === 'partial') issue('PARTIAL_USAGE');
    const metrics = normalized.metrics;
    if (options.unknownUsage) {
      // Failed terminal results can contain observed partial consumption. A
      // positive validated token component distinguishes this from all-zero
      // crash placeholders; missing/invalid siblings keep their own quality.
      const knownPartialTokens = options.retainKnownPartialUsage === true && METRIC_KEYS.some(key =>
        key.endsWith('Tokens') && ['measured', 'estimated'].includes(metrics[key].quality) &&
        metrics[key].value !== null && BigInt(metrics[key].value) > 0n);
      if (!knownPartialTokens) for (const key of METRIC_KEYS) metrics[key] = metric(null, 'unknown', options.unknownUsage);
      issue(options.unknownUsage);
    }
    metrics.modelCalls = granularity === 'request' && options.requestObserved !== false ? metric('1') : metric(null, 'unknown', options.modelCallReason || 'AGGREGATE_CALL_COUNT_UNKNOWN');
    if (!options.numericEvidence && (metrics.inputTokens.value === null || metrics.outputTokens.value === null))
      issue('TOKEN_COVERAGE_INCOMPLETE');
    const model = options.model === null ? null : safeId(options.model) || checkpoint.model || safeId(context.model);
    if (!model && !options.numericEvidence) issue('MODEL_UNAVAILABLE');
    const timestamp = Object.hasOwn(options, 'timestamp') ? timeOf(options.timestamp) : timeOf(context.timestamp);
    if (!timestamp) issue('TIMESTAMP_UNAVAILABLE');
    const tierValue = options.serviceTier !== undefined ? options.serviceTier : context.serviceTier;
    const serviceTier = safeTier(tierValue);
    if (tierValue !== undefined && tierValue !== null && !serviceTier) issue('SERVICE_TIER_INVALID');
    const event = {
      schemaVersion: 1,
      id: hash([projectId, provider, scopeId, requestId]),
      projectId, provider, model, serviceTier,
      client: safeId(context.client) || adapter,
      agentId: safeId(context.agentId), sessionId,
      role, taskId: safeId(context.taskId), runId: safeId(context.runId),
      attemptId: safeId(context.attemptId), machineId: safeId(context.machineId),
      timestamp, observedAt: Object.hasOwn(options, 'observedAt') ? timeOf(options.observedAt) : timestamp,
      phase: PHASES.has(context.phase) ? context.phase : 'unknown',
      granularity, overlapKey: sessionId ? hash([projectId, provider, scopeId, sessionId]) : null,
      status,
      revision: Number.isSafeInteger(options.revision) && options.revision >= 0 ? options.revision : null,
      metrics,
      rawUsage: normalized.rawUsage,
      ...(normalized.modality ? { modality: normalized.modality } : {}),
      ...(options.reportedCost ? { reportedCost: options.reportedCost } : {}),
      source: {
        adapter, version: usageAdapterVersion(adapter), scopeId, sourceId, requestId,
        schema: normalized.schema,
        cumulative: options.cumulative === true,
        ...(serviceTier ? { serviceTierSource: options.serviceTier !== undefined ? 'provider' : 'source-context' } : {}),
        order: checkpoint.ordinal,
        ...(options.scope ? { scope: options.scope } : {}),
        ...(options.estimator ? { estimator: options.estimator } : {}),
      },
    };
    events.push(event);
    acceptedRecords += 1;
  };

  if (ADAPTERS.includes(adapter) && scopeId && projectId && Array.isArray(records)) {
    if (records.length > maxRecords) issue('RECORD_LIMIT_REACHED');
    for (const record of records.slice(0, maxRecords)) {
      observedRecords += 1;
      checkpoint.ordinal += 1;
      if (!Number.isSafeInteger(checkpoint.ordinal)) { issue('SOURCE_ORDER_OVERFLOW'); break; }
      if (!isObject(record)) { issue('RECORD_INVALID'); continue; }
      const event = isObject(record.event) ? record.event : record;
      const timestamp = timeOf(event.timestamp, record.receivedAt, context.timestamp);


      if (adapter === 'shift-sdk-receipt') {
        // Qualification-client receipt, not a model usage or token receipt.
        const at = timeOf(event.atUtc);
        if (event.schemaVersion !== 1 || typeof event.inputSha256 !== 'string' ||
            !/^[a-f0-9]{64}$/i.test(event.inputSha256) || !at || at !== event.atUtc ||
            typeof event.cleanClose !== 'boolean' || !['passed', 'failed-or-unconfirmed'].includes(event.status) ||
            event.frameMeasurement !== SDK_RECEIPT_FRAME_MEASUREMENT) {
          issue('SDK_RECEIPT_SCHEMA_UNSUPPORTED');
          continue;
        }
        const required = ['calls', 'cliCount', 'maximumNeutralResultBytes', 'maximumActualSdkResultBytes',
          'maximumDecodedIncomingFrameBytes', 'maximumDecodedOutgoingFrameBytes'];
        const rawUsage = {};
        let invalid = false;
        for (const key of [...required, 'connections', 'cataloguePages']) {
          if (!Object.hasOwn(event, key) && !required.includes(key)) continue;
          const count = countString(event[key]);
          if (count === null) invalid = true;
          else rawUsage[key] = count;
        }
        if (invalid) { issue('SDK_RECEIPT_COUNTER_INVALID'); continue; }
        if (BigInt(rawUsage.calls) > 32n || BigInt(rawUsage.cliCount) > 32n ||
            BigInt(rawUsage.maximumNeutralResultBytes) > BigInt(rawUsage.maximumActualSdkResultBytes) ||
            BigInt(rawUsage.maximumActualSdkResultBytes) > BigInt(rawUsage.maximumDecodedIncomingFrameBytes)) {
          issue('SDK_RECEIPT_COUNTER_INCONSISTENT');
          continue;
        }
        const metrics = emptyMetrics('NOT_CAPTURED_BY_SDK_RECEIPT');
        // calls increments immediately before client.callTool. The passed
        // contract proves each returned an inspected tools/call result.
        // On failed/unconfirmed runs the raw wrapper counter cannot prove send.
        if (event.status === 'passed') metrics.serviceRequests = metric(rawUsage.calls);
        else issue('SDK_RECEIPT_CALL_COMPLETION_UNPROVEN');
        makeEvent('shift', 'sdk-receipt:' + hash([event.inputSha256.toLowerCase(), at, 'sdk-qualification-tools-call']), {}, {
          numericEvidence: { metrics, rawUsage, warnings: [], schema: 'shift/sdk-qualification-receipt-v1' },
          model: null, serviceTier: null, timestamp: at, granularity: 'session',
          status: event.status === 'passed' && event.cleanClose ? 'final' : 'partial',
          requestObserved: false, modelCallReason: 'NOT_CAPTURED_BY_SDK_RECEIPT',
          scope: 'sdk-qualification-tools-call',
        });
        for (const code of ['TOKEN_USAGE_NOT_CAPTURED', 'MODEL_TOOL_CALLS_NOT_OBSERVED',
          'SDK_RECEIPT_TOOLS_CALL_SCOPE_ONLY', 'AGGREGATE_BYTE_TOTALS_UNAVAILABLE', 'WORKLOAD_STARTS_UNAVAILABLE']) issue(code);
      } else if (adapter === 'shift-audit') {
        // Reuse the neutral gateway's recorded event semantics. Dispatch means
        // an attempted backend launch, never proof that a workload/model ran.
        const audit = checkpoint.audit ||= {
          started: false, closed: false, lastMonotonicNs: null,
          toolCalls: '0', toolResults: '0', backendDispatches: '0', backendResults: '0', serviceRequests: '0',
        };
        const kind = event.event;
        const known = ['session.start', 'session.close', 'tool.call', 'tool.result', 'backend.dispatch', 'backend.result', 'protocol.call'];
        if (!known.includes(kind)) { issue('AUDIT_RECORD_UNSUPPORTED'); continue; }
        const at = timeOf(event.utc);
        const monotonic = countString(event.monotonic_ns);
        if (!at || !/Z$/.test(event.utc || '') || monotonic === null) issue('AUDIT_RECORD_SCHEMA_INVALID');
        if (monotonic !== null) {
          if (audit.lastMonotonicNs !== null && BigInt(monotonic) < BigInt(audit.lastMonotonicNs)) issue('AUDIT_MONOTONIC_ORDER_INVALID');
          else audit.lastMonotonicNs = monotonic;
        }
        if (kind === 'session.start') {
          if (audit.started) { issue('AUDIT_MULTIPLE_SESSION_HEADERS'); continue; }
          const session = safeId(event.session);
          if (!session) { issue('SESSION_ID_MISSING'); continue; }
          checkpoint.sessionId = session;
          checkpoint.sessionStart = at;
          audit.started = true;
          if (safeId(context.sessionId) && context.sessionId !== session) issue('SESSION_SCOPE_MISMATCH');
          continue;
        }
        const sessionId = checkpoint.sessionId || safeId(context.sessionId);
        if (!sessionId) { issue('SESSION_ID_MISSING'); continue; }
        if (!audit.started) issue('AUDIT_SESSION_START_UNAVAILABLE');
        if (audit.closed) issue('AUDIT_RECORD_AFTER_CLOSE');
        if (kind === 'session.close') {
          audit.closed = true;
          if (!audit.started || [
            ['model_tool_calls', 'toolCalls'], ['backend_dispatches', 'backendDispatches'], ['service_requests', 'serviceRequests'],
          ].some(([raw, key]) => countString(event[raw]) !== audit[key]) ||
              audit.toolCalls !== audit.toolResults || audit.backendDispatches !== audit.backendResults)
            issue('AUDIT_CLOSE_COUNTERS_MISMATCH');
          // These are cumulative session assertions, not additional usage.
          continue;
        }
        const rawUsage = {};
        const take = key => {
          const value = countString(event[key]);
          if (value !== null) rawUsage[key] = value;
          return value;
        };
        const call = ['tool.call', 'tool.result', 'backend.dispatch', 'backend.result'].includes(kind) ? take('call') : null;
        const serial = kind === 'protocol.call' ? take('control_call') :
          kind.startsWith('backend.') ? take('backend_dispatch') : call;
        if (serial === null || serial === '0' || (kind !== 'protocol.call' && (call === null || call === '0'))) {
          issue('AUDIT_RECORD_ID_INVALID'); continue;
        }
        const metrics = emptyMetrics('NOT_CAPTURED_BY_GATEWAY');
        const increment = (key, sequence) => {
          audit[key] = String(BigInt(audit[key]) + 1n);
          if (sequence !== undefined && sequence !== audit[key]) issue('AUDIT_SEQUENCE_INVALID');
        };
        if (kind === 'tool.call') {
          increment('toolCalls', call);
          metrics.toolCalls = metric('1');
        } else if (kind === 'backend.dispatch') {
          increment('backendDispatches', serial);
          metrics.backendDispatches = metric('1');
        } else if (kind === 'protocol.call') {
          increment('serviceRequests', serial);
          if (!['initialize', 'ping', 'tools/list'].includes(event.method)) issue('AUDIT_SERVICE_METHOD_INVALID');
          metrics.serviceRequests = metric('1');
        } else if (kind === 'tool.result') {
          increment('toolResults');
          const serialized = take('delivered_serialized_bytes'), text = take('delivered_text_bytes');
          take('backend_dispatches_total');
          const hashValid = typeof event.delivered_sha256 === 'string' && /^[a-f0-9]{64}$/.test(event.delivered_sha256);
          if (serialized !== null && text !== null && BigInt(text) <= BigInt(serialized) && hashValid) {
            // UTF-8 bytes of the serialized MCP result, not characters, model
            // tokens, captured backend output, or outer JSON-RPC envelope bytes.
            metrics.toolResponseBytes = metric(serialized);
            if (BigInt(serialized) > 2048n || BigInt(text) > 2048n) issue('AUDIT_RESPONSE_CAP_EXCEEDED');
          } else issue('AUDIT_DELIVERED_METRIC_INVALID');
        } else if (kind === 'backend.result') {
          increment('backendResults');
          for (const key of ['observed_stdout_bytes', 'observed_stderr_bytes', 'captured_bytes']) take(key);
          if (event.capture_truncated === true) issue('AUDIT_CAPTURE_TRUNCATED');
          if (event.timed_out === true) issue('AUDIT_BACKEND_TIMED_OUT');
        }
        makeEvent('shift', 'audit:' + kind + ':' + hash([sessionId, serial]), {}, {
          numericEvidence: { metrics, rawUsage, warnings: [], schema: 'shift/neutral-gateway-audit-v1' },
          model: null, serviceTier: null, timestamp: at, sessionId,
          status: 'final', requestObserved: false, modelCallReason: 'NOT_CAPTURED_BY_GATEWAY',
          scope: 'neutral-gateway-' + kind.replace('.', '-'),
        });
      } else if (adapter === 'estimated-usage') {
        const estimate = event.estimator;
        const model = safeId(event.model);
        const scopes = ['visible-input', 'visible-output', 'visible-tool-io', 'visible-messages', 'visible-content'];
        if (event.schemaVersion !== 1 || !isObject(estimate) || !safeId(estimate.name) || !safeId(estimate.version) ||
            !model || estimate.model !== model || !scopes.includes(estimate.contentScope) ||
            typeof estimate.contentSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(estimate.contentSha256)) {
          issue('ESTIMATOR_PROVENANCE_REQUIRED');
          continue;
        }
        if (countString(event.inputTokens) === null && countString(event.outputTokens) === null) {
          issue('ESTIMATED_COUNTS_UNAVAILABLE');
          continue;
        }
        if (!safeId(event.provider)) { issue('PROVIDER_UNAVAILABLE'); continue; }
        makeEvent(event.provider, event.id, {}, {
          model, timestamp, status: 'partial', requestObserved: false,
          estimatedUsage: { inputTokens: event.inputTokens, outputTokens: event.outputTokens },
          scope: 'visible-content-estimate', estimator: {
            name: estimate.name, version: estimate.version, model,
            contentScope: estimate.contentScope, contentSha256: estimate.contentSha256.toLowerCase(),
          },
        });
        issue('VISIBLE_CONTENT_ESTIMATE');
      } else if (adapter === 'openai-api') {
        const response = isObject(event.response) ? event.response : event;
        if (!Object.hasOwn(response, 'usage')) continue;
        const requestId = response.id || event.response_id || event.request_id || (records.length === 1 ? context.requestId : null);
        const createdValue = response.created_at ?? response.created;
        const createdDate = Number.isSafeInteger(createdValue) && Number.isSafeInteger(createdValue * 1000) ? new Date(createdValue * 1000) : null;
        const created = createdDate && Number.isFinite(createdDate.getTime()) ? safeTime(createdDate.toISOString()) : null;
        const hasCreated = createdValue !== undefined && createdValue !== null;
        if (hasCreated && created === null) issue('TIMESTAMP_INVALID');
        const terminal = ['response.completed', 'response.incomplete', 'response.failed'].includes(event.type);
        const status = (typeof event.type === 'string' && event.type.startsWith('response.')) && !terminal ? 'partial' :
          config.streaming === true && !terminal ? 'partial' : 'final';
        makeEvent('openai', requestId, response.usage, {
          model: response.model, timestamp: hasCreated ? created : timestamp, status, serviceTier: response.service_tier,
          revision: event.sequence_number, sessionId: event.session_id || context.sessionId,
        });
      } else if (adapter === 'anthropic-api') {
        if (event.type === 'message_start' && isObject(event.message)) {
          checkpoint.anthropicMessage = { id: safeId(event.message.id), model: safeId(event.message.model), serviceTier: safeTier(event.message.usage?.service_tier), usage: sanitizedUsage(event.message.usage) };
          makeEvent('anthropic', event.message.id, event.message.usage, { model: event.message.model, timestamp, status: 'partial', serviceTier: event.message.usage?.service_tier });
        } else if (event.type === 'message_delta' && checkpoint.anthropicMessage) {
          checkpoint.anthropicMessage.usage = { ...checkpoint.anthropicMessage.usage, ...sanitizedUsage(event.usage) };
          makeEvent('anthropic', checkpoint.anthropicMessage.id, checkpoint.anthropicMessage.usage, {
            model: checkpoint.anthropicMessage.model, timestamp, status: 'partial', serviceTier: checkpoint.anthropicMessage.serviceTier,
          });
        } else if (event.type === 'message_stop' && checkpoint.anthropicMessage) {
          makeEvent('anthropic', checkpoint.anthropicMessage.id, checkpoint.anthropicMessage.usage, {
            model: checkpoint.anthropicMessage.model, timestamp, status: 'final', serviceTier: checkpoint.anthropicMessage.serviceTier,
          });
          delete checkpoint.anthropicMessage;
        } else if (Object.hasOwn(event, 'usage')) {
          makeEvent('anthropic', event.id || event.request_id || (records.length === 1 ? context.requestId : null), event.usage, {
            model: event.model, timestamp, status: config.streaming === true ? 'partial' : 'final', serviceTier: event.usage?.service_tier,
          });
        }
      } else if (adapter === 'gemini-api') {
        if (!Object.hasOwn(event, 'usageMetadata')) continue;
        const terminal = Array.isArray(event.candidates) && event.candidates.some(candidate => candidate?.finishReason);
        makeEvent('google', event.responseId || event.request_id || (records.length === 1 ? context.requestId : null), event.usageMetadata, {
          model: event.modelVersion, timestamp, serviceTier: event.usageMetadata?.serviceTier,
          status: config.streaming === true && !terminal ? 'partial' : 'final',
        });
      } else if (adapter === 'claude-code' || adapter === 'claude-transcript') {
        const sessionId = safeId(event.session_id) || safeId(event.sessionId);
        if (sessionId) checkpoint.sessionId = sessionId;
        if (event.type === 'system' && event.subtype === 'init') {
          observeModel(event.model);
          if (!checkpoint.sessionStart) checkpoint.sessionStart = timestamp;
        }
        if (adapter === 'claude-code' && event.type === 'result') {
          if (!Object.hasOwn(event, 'usage')) { issue('RESULT_USAGE_MISSING'); continue; }
          // result.usage is current main-loop turn; modelUsage is cumulative and
          // includes a different scope. Never add either to assistant messages.
          const models = isObject(event.modelUsage) ? Object.keys(event.modelUsage).filter(safeId) : [];
          const model = models.length > 1 ? null : models[0] || checkpoint.model;
          const turnId = safeId(event.uuid) || safeId(event.request_id) ||
            (safeId(context.turnId) && checkpoint.sessionId ? checkpoint.sessionId + ':' + context.turnId : null);
          const failed = event.is_error === true || (typeof event.subtype === 'string' && event.subtype.startsWith('error_'));
          let reportedCost;
          if (Object.hasOwn(event, 'total_cost_usd')) {
            const amount = costString(event.total_cost_usd);
            const costSession = checkpoint.sessionId || safeId(context.sessionId);
            if (amount !== null && costSession && !failed) reportedCost = {
              amount, currency: 'USD', basis: 'client-estimate', aggregation: 'snapshot',
              scopeId: hash([projectId, 'anthropic', scopeId, costSession, 'client-cost-snapshot']), sourceField: 'total_cost_usd',
            };
            else issue('CLIENT_COST_SCOPE_OR_VALUE_UNAVAILABLE');
          }
          makeEvent('anthropic', turnId, event.usage, {
            reportedCost,
            model, timestamp, sessionId: checkpoint.sessionId, granularity: 'turn',
            status: failed ? 'partial' : 'final',
            unknownUsage: failed ? 'CLAUDE_ERROR_USAGE_INCOMPLETE' : null,
            retainKnownPartialUsage: failed,
            scope: 'main-loop-turn',
          });
          if (config.coverageScope !== 'main-loop') issue('MAIN_LOOP_ONLY');
          if (models.length > 1) issue('AGGREGATE_MODEL_UNKNOWN');
        }
        if (adapter === 'claude-transcript' && event.type === 'assistant' && isObject(event.message)) {
          if (!Object.hasOwn(event.message, 'usage')) continue;
          makeEvent('anthropic', event.message.id || event.requestId, event.message.usage, {
            model: event.message.model, timestamp, sessionId: checkpoint.sessionId, serviceTier: event.message.usage?.service_tier,
            status: config.finalUsage === true ? 'final' : 'partial',
            scope: 'assistant-message',
          });
          if (config.finalUsage !== true) issue('TRANSCRIPT_OUTPUT_FINALITY_UNPROVEN');
        }
      } else if (adapter === 'codex') {
        const payload = isObject(event.payload) ? event.payload : event;
        if (event.type === 'session_meta') {
          const sessionId = safeId(payload.id) || safeId(payload.session_id);
          if (sessionId) checkpoint.sessionId = sessionId;
          checkpoint.sessionStart = timeOf(payload.timestamp, event.timestamp, record.receivedAt, context.timestamp, checkpoint.sessionStart);
          checkpoint.forked ||= Boolean(payload.forked_from_id || payload.parent_session_id || payload.parent_session);
          observeModel(payload.model);
          continue;
        }
        if (event.type === 'turn_context') {
          observeModel(payload.model);
          checkpoint.turnId = safeId(payload.turn_id) || safeId(payload.id) || checkpoint.turnId;
          continue;
        }
        const mode = config.mode || 'session';
        if (mode === 'request') {
          // Explicit per-response records only. A cumulative token_count with a
          // turn id cannot establish the identities of individual requests.
          const responseId = safeId(payload.response_id) || safeId(event.response_id);
          const usage = isObject(payload.usage) ? payload.usage : null;
          if (!responseId || !usage) {
            if (payload.type === 'token_count') issue('PER_REQUEST_USAGE_UNAVAILABLE');
            continue;
          }
          makeEvent('openai', responseId, usage, {
            schema: 'codex', model: payload.model, timestamp,
            sessionId: payload.session_id || payload.thread_id || event.session_id || event.thread_id || checkpoint.sessionId, status: 'final',
          });
          continue;
        }
        if (mode !== 'session') { issue('CODEX_MODE_UNSUPPORTED'); continue; }
        if (payload.type !== 'token_count') continue;
        const info = isObject(payload.info) ? payload.info : null;
        if (!info || !isObject(info.total_token_usage)) continue;
        if (checkpoint.forked) { issue('FORK_BASELINE_UNKNOWN'); continue; }
        if (payload.synthetic === true || info.synthetic === true || payload.estimated === true) {
          issue('SYNTHETIC_USAGE_NOT_PROVIDER_MEASURED');
          continue;
        }
        const total = info.total_token_usage;
        if (countString(total.total_tokens) !== null && BigInt(total.total_tokens) > 0n &&
            countString(total.input_tokens) === '0' && countString(total.output_tokens) === '0') {
          issue('SYNTHETIC_CONTEXT_WINDOW_SNAPSHOT');
          continue;
        }
        const sessionId = checkpoint.sessionId || safeId(context.sessionId);
        if (!sessionId) { issue('SESSION_ID_MISSING'); continue; }
        makeEvent('openai', 'session:' + sessionId, info.total_token_usage, {
          schema: 'codex', model: checkpoint.mixedModels ? null : checkpoint.model,
          timestamp: checkpoint.sessionId ? timeOf(checkpoint.sessionStart) : timeOf(context.timestamp), observedAt: timestamp,
          sessionId, granularity: 'session', cumulative: true, status: 'partial',
          scope: 'session-cumulative',
        });
        issue('SESSION_CUMULATIVE_SCOPE');
        if (checkpoint.mixedModels) issue('AGGREGATE_MODEL_UNKNOWN');
        // last_token_usage, context-window usage and totals are overlapping views.
      }
    }
  }
  if (adapter === 'shift-audit') {
    for (const code of ['GATEWAY_AUDIT_INTERNAL_ONLY', 'TOKEN_USAGE_NOT_CAPTURED', 'WORKLOAD_STARTS_UNAVAILABLE', 'REQUEST_BYTES_UNAVAILABLE']) issue(code);
    if (!checkpoint.audit?.closed) issue('AUDIT_SESSION_NOT_CLOSED');
  }
  const reasons = [...diagnostics.keys()];
  return {
    events,
    coverage: { complete: reasons.length === 0 && acceptedRecords > 0, reasons, observedRecords, acceptedRecords },
    diagnostics: [...diagnostics].map(([code, count]) => ({ code, count })),
    checkpoint,
  };
}

export function parseUsageText(text, config = {}) {
  if (Buffer.isBuffer(text)) {
    // Retain a valid BOM so parsing and byte positions match the original text.
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(text); }
    catch { fail('USAGE_SOURCE_ENCODING', 'Usage sources must contain valid UTF-8 bytes.'); }
  }
  if (typeof text !== 'string') throw new TypeError('Usage source must be UTF-8 text.');
  const byteLength = Buffer.byteLength(text, 'utf8');
  const maxBytes = Math.min(64 * 1024 * 1024, Number.isSafeInteger(config.maxBytes) ? config.maxBytes : 64 * 1024 * 1024);
  if (byteLength > maxBytes) {
    const result = adaptUsageRecords([], config);
    result.coverage.complete = false;
    result.coverage.reasons.push('SOURCE_BYTE_LIMIT');
    result.diagnostics.push({ code: 'SOURCE_BYTE_LIMIT', count: 1 });
    return { ...result, consumedBytes: 0, incompleteTail: false };
  }
  if (config.adapter === PILOT_RECEIPT_ADAPTER) return parsePilotReceiptText(text, config);
  const format = config.format || (['claude-code', 'claude-transcript', 'codex', 'shift-audit'].includes(config.adapter) ? 'jsonl' : 'json');
  const records = [];
  const maxRecords = Math.min(100000, Math.max(1, Number.isSafeInteger(config.maxRecords) ? config.maxRecords : 100000));
  const parseErrors = [];
  let consumedBytes = 0;
  let incompleteTail = false;
  if (format === 'json') {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed) && parsed.length > maxRecords) parseErrors.push('RECORD_LIMIT_REACHED');
      else {
        if (Array.isArray(parsed)) records.push(...parsed);
        else records.push(parsed);
        consumedBytes = byteLength;
      }
    } catch { parseErrors.push('JSON_INVALID'); }
  } else if (format === 'jsonl') {
    const chunks = text.match(/[^\n]*\n|[^\n]+$/g) || [];
    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index];
      if (records.length >= maxRecords) { parseErrors.push('RECORD_LIMIT_REACHED'); break; }
      const line = chunk.trim();
      const lastWithoutNewline = index === chunks.length - 1 && !chunk.endsWith('\n');
      if (lastWithoutNewline && config.requireNewline === true && line) { incompleteTail = true; break; }
      if (!line) { consumedBytes += Buffer.byteLength(chunk, 'utf8'); continue; }
      try { records.push(JSON.parse(line)); }
      catch {
        if (lastWithoutNewline) { incompleteTail = true; break; }
        parseErrors.push('JSONL_RECORD_INVALID');
      }
      consumedBytes += Buffer.byteLength(chunk, 'utf8');
    }
  } else parseErrors.push('FORMAT_UNSUPPORTED');
  const result = adaptUsageRecords(records, config);
  if (incompleteTail) parseErrors.push('INCOMPLETE_TAIL');
  for (const code of new Set(parseErrors)) {
    result.coverage.complete = false;
    result.coverage.reasons.push(code);
    result.diagnostics.push({ code, count: parseErrors.filter(value => value === code).length });
  }
  if (!records.length && !parseErrors.length) {
    result.coverage.complete = false;
    result.coverage.reasons.push('NO_USAGE_RECORDS');
    result.diagnostics.push({ code: 'NO_USAGE_RECORDS', count: 1 });
  }
  return { ...result, consumedBytes, incompleteTail };
}

export const parseUsage = parseUsageText;
export { METRIC_KEYS };
