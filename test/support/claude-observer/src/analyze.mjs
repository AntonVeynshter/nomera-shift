import { createHash } from 'node:crypto';

export const EXPECTED_CLIENT_VERSION = '2.1.337';
export const TOOL_TEXT_CAP_BYTES = 2048;
export const MAX_INPUT_BYTES = 64 * 1024 * 1024;
const IO_TOOLS = new Set(['mcp__measure__execute', 'mcp__measure__page']);
const NON_IO_TOOL = 'EndConversation';
const KNOWN_EVENT_TYPES = new Set(['system', 'assistant', 'user', 'result', 'stream_event', 'rate_limit_event', 'tool_progress', 'tool_use_summary', 'auth_status']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (value, key) => object(value) && Object.hasOwn(value, key);
const bytes = value => Buffer.byteLength(value, 'utf8');
const sha256 = value => createHash('sha256').update(value).digest('hex');
const canonical = value => Array.isArray(value) ? value.map(canonical) : object(value)
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const fingerprint = value => sha256(JSON.stringify(canonical(value)));
const replayInvariant = value => { const { isReplay, ...body } = value; return fingerprint(body); };

// Only narrow metadata is retained. Prompts, inputs, result bodies, errors,
// authentication metadata and arbitrary extra fields never enter the report.
function metadata(value) {
  if (typeof value !== 'string') return null;
  if (/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(value) &&
      !/(?:sk[-_]|bearer|password|secret|api[-_]?key|gh[pousr]_)/i.test(value)) return value;
  return { redacted: true, sha256: sha256(value) };
}

function iso(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

export class ObserverError extends Error {
  constructor(code) { super(code); this.name = 'ObserverError'; this.code = code; }
}

class Analyzer {
  constructor({ sourceCommandCount = null, allowEndConversation = false } = {}) {
    if (sourceCommandCount !== null && (!Number.isSafeInteger(sourceCommandCount) || sourceCommandCount < 0)) throw new ObserverError('SOURCE_COUNT_INVALID');
    if (typeof allowEndConversation !== 'boolean') throw new ObserverError('OPTION_INVALID');
    this.options = { sourceCommandCount, allowEndConversation };
    this.allowed = new Set(IO_TOOLS);
    if (allowEndConversation) this.allowed.add(NON_IO_TOOL);
    this.issues = []; this.uses = new Map(); this.results = new Map(); this.resultOccurrences = [];
    this.finalRecords = []; this.finalIds = new Map(); this.sessions = new Set();
    this.usageMessageIds = new Set(); this.assistantModels = new Set(); this.partialTools = new Map();
    this.semanticRecords = []; this.semanticIds = new Map();
    this.counts = { lines: 0, blankLines: 0, parsedRecords: 0, invalidRecords: 0, wrapperRecords: 0,
      assistantUsageRecords: 0, assistantUsageRecordsWithoutMessageId: 0,
      toolUseOccurrences: 0, toolResultOccurrences: 0, duplicateToolUseOccurrences: 0,
      duplicateToolResultOccurrences: 0, finalResultOccurrences: 0, duplicateFinalResultOccurrences: 0,
      replayMarkedRecords: 0, initOccurrences: 0, duplicateInitOccurrences: 0 };
    this.eventCounts = Object.create(null);
    this.init = null; this.rawInit = null; this.initSignature = null; this.firstTool = null;
    this.selectedFinal = null; this.finalConflict = false;
  }
  issue(severity, code, line = null, extra = {}) { this.issues.push({ severity, code, line, ...extra }); }
  observation(raw, wrapper, line) {
    const receivedAt = iso(wrapper?.receivedAt);
    const elapsedMs = typeof wrapper?.elapsedMs === 'number' && Number.isFinite(wrapper.elapsedMs) && wrapper.elapsedMs >= 0 ? wrapper.elapsedMs : null;
    if (wrapper?.receivedAt != null && receivedAt === null) this.issue('fail', 'INVALID_OBSERVER_TIMESTAMP', line);
    if (wrapper?.elapsedMs != null && elapsedMs === null) this.issue('fail', 'INVALID_OBSERVER_ELAPSED_MS', line);
    const eventReportedAt = iso(raw.timestamp);
    return { line, receivedAt, elapsedMs, eventReportedAt,
      timestampSource: receivedAt !== null ? 'observer.receivedAt' : eventReportedAt !== null ? 'event.timestamp' : null };
  }
  line(text, line) {
    this.counts.lines += 1;
    if (text.trim() === '') { this.counts.blankLines += 1; return; }
    let raw;
    try { raw = JSON.parse(text); }
    catch { this.counts.invalidRecords += 1; this.issue('fail', 'INVALID_JSONL_RECORD', line); return; }
    if (!object(raw)) { this.counts.invalidRecords += 1; this.issue('fail', 'JSONL_RECORD_NOT_OBJECT', line); return; }
    let wrapper = null;
    if (!own(raw, 'type') && own(raw, 'event')) { wrapper = raw; raw = raw.event; this.counts.wrapperRecords += 1; }
    if (!object(raw) || typeof raw.type !== 'string') { this.counts.invalidRecords += 1; this.issue('fail', 'EVENT_TYPE_MISSING', line); return; }
    this.counts.parsedRecords += 1;
    const kind = KNOWN_EVENT_TYPES.has(raw.type) ? raw.type : 'unknown';
    this.eventCounts[kind] = (this.eventCounts[kind] ?? 0) + 1;
    if (kind === 'unknown') { this.issue('fail', 'UNSUPPORTED_EVENT_TYPE', line); return; }
    if (typeof raw.session_id === 'string') this.sessions.add(raw.session_id);
    if (raw.isReplay === true) this.counts.replayMarkedRecords += 1;
    const observed = this.observation(raw, wrapper, line);
    if (['assistant', 'user', 'stream_event'].includes(kind)) {
      const signature = replayInvariant(raw);
      const key = kind + ':' + (typeof raw.uuid === 'string' ? raw.uuid : signature);
      const previous = this.semanticIds.get(key);
      if (previous && previous !== signature) this.issue('fail', 'CONFLICTING_EVENT_UUID', line);
      if (!previous) {
        this.semanticIds.set(key, signature);
        if (raw.isReplay !== true) this.semanticRecords.push({ line, type: kind });
      }
    }
    if (kind === 'system' && raw.subtype === 'init') this.initRecord(raw, observed);
    else if (kind === 'assistant') this.assistant(raw, observed);
    else if (kind === 'user') this.user(raw, observed);
    else if (kind === 'result') this.finalRecord(raw, observed);
    else if (kind === 'stream_event' && raw.event?.type === 'content_block_start' && raw.event.content_block?.type === 'tool_use') {
      const block = raw.event.content_block;
      if (!this.allowed.has(block.name)) this.issue('fail', 'UNEXPECTED_PARTIAL_TOOL', line, { toolName: metadata(block.name) });
      if (typeof block.id === 'string') {
        const previous = this.partialTools.get(block.id);
        if (previous && previous.name !== block.name) this.issue('fail', 'CONFLICTING_PARTIAL_TOOL_ID', line, { toolUseId: metadata(block.id) });
        else if (!previous) this.partialTools.set(block.id, { name: block.name, line });
      }
      else this.issue('incomplete', 'PARTIAL_TOOL_ID_MISSING', line);
    }
  }
  initRecord(raw, observed) {
    this.counts.initOccurrences += 1;
    const selected = { model: raw.model ?? null, session_id: raw.session_id ?? null,
      tools: raw.tools ?? null, claude_code_version: raw.claude_code_version ?? null };
    const signature = fingerprint(selected);
    if (this.rawInit) {
      if (signature === this.initSignature) this.counts.duplicateInitOccurrences += 1;
      else this.issue('fail', 'CONFLICTING_INIT_RECORD', observed.line);
      return;
    }
    this.rawInit = selected; this.initSignature = signature;
    for (const key of ['model', 'session_id', 'claude_code_version']) if (typeof selected[key] !== 'string' || !selected[key]) this.issue('incomplete', 'INIT_METADATA_MISSING', observed.line, { field: key });
    if (typeof raw.claude_code_version === 'string' && raw.claude_code_version !== EXPECTED_CLIENT_VERSION) this.issue('fail', 'CLIENT_VERSION_MISMATCH', observed.line);
    if (!Array.isArray(raw.tools) || raw.tools.some(tool => typeof tool !== 'string')) this.issue('incomplete', 'INIT_TOOLS_UNAVAILABLE', observed.line);
    const tools = Array.isArray(raw.tools) ? raw.tools.filter(tool => typeof tool === 'string') : null;
    for (const tool of tools ?? []) if (!this.allowed.has(tool)) this.issue('fail', 'UNEXPECTED_ADVERTISED_TOOL', observed.line, { toolName: metadata(tool) });
    this.init = { ...observed, model: metadata(raw.model), sessionId: metadata(raw.session_id),
      clientVersion: metadata(raw.claude_code_version), tools: tools?.map(metadata) ?? null };
  }
  assistant(raw, observed) {
    const message = raw.message;
    if (!object(message)) { this.issue('fail', 'ASSISTANT_MESSAGE_MISSING', observed.line); return; }
    if (typeof message.model === 'string') this.assistantModels.add(message.model);
    if (own(message, 'usage')) {
      this.counts.assistantUsageRecords += 1;
      if (typeof message.id === 'string') this.usageMessageIds.add(message.id);
      else this.counts.assistantUsageRecordsWithoutMessageId += 1;
    }
    if (typeof message.content === 'string') return; // Model prose is never tool output.
    if (!Array.isArray(message.content)) { this.issue('fail', 'ASSISTANT_CONTENT_UNAVAILABLE', observed.line); return; }
    for (const block of message.content) {
      if (!object(block)) { this.issue('fail', 'UNKNOWN_ASSISTANT_CONTENT_TYPE', observed.line); continue; }
      if (block.type === 'tool_use') this.toolUse(block, raw, observed);
      else if (!['text', 'thinking', 'redacted_thinking'].includes(block.type)) this.issue('fail', 'UNKNOWN_ASSISTANT_CONTENT_TYPE', observed.line);
    }
  }
  toolUse(block, raw, observed) {
    this.counts.toolUseOccurrences += 1;
    if (!this.firstTool) this.firstTool = { ...observed, toolUseId: metadata(block.id), toolName: metadata(block.name) };
    if (typeof block.id !== 'string' || block.id.length === 0 || block.id.length > 512) { this.issue('fail', 'TOOL_USE_ID_INVALID', observed.line); return; }
    if (typeof block.name !== 'string' || !this.allowed.has(block.name)) this.issue('fail', 'UNEXPECTED_INVOKED_TOOL', observed.line, { toolUseId: metadata(block.id), toolName: metadata(block.name) });
    if (!object(block.input)) this.issue('fail', 'TOOL_INPUT_SHAPE_UNAVAILABLE', observed.line, { toolUseId: metadata(block.id) });
    const signature = fingerprint({ name: block.name ?? null, input: block.input ?? null });
    const previous = this.uses.get(block.id);
    if (previous) {
      previous.record.occurrences += 1;
      if (previous.signature === signature) this.counts.duplicateToolUseOccurrences += 1;
      else this.issue('fail', 'CONFLICTING_TOOL_USE_ID', observed.line, { toolUseId: metadata(block.id) });
      return;
    }
    this.uses.set(block.id, { rawName: block.name, signature,
      record: { toolUseId: metadata(block.id), toolName: metadata(block.name), firstObservation: observed,
        occurrences: 1, replayMarked: raw.isReplay === true,
        classification: IO_TOOLS.has(block.name) ? 'measure_io' : block.name === NON_IO_TOOL && this.options.allowEndConversation ? 'declared_non_io' : 'not_allowed' } });
  }
  user(raw, observed) {
    const content = raw.message?.content;
    if (typeof content === 'string') return;
    if (!Array.isArray(content)) { this.issue('fail', 'USER_CONTENT_UNAVAILABLE', observed.line); return; }
    for (const block of content) {
      if (object(block) && block.type === 'tool_result') this.toolResult(block, raw, observed);
      else if (!object(block) || !['text', 'image', 'document'].includes(block.type)) this.issue('fail', 'UNKNOWN_USER_CONTENT_TYPE', observed.line);
    }
  }
  toolResult(block, raw, observed) {
    this.counts.toolResultOccurrences += 1;
    const id = typeof block.tool_use_id === 'string' && block.tool_use_id.length > 0 && block.tool_use_id.length <= 512 ? block.tool_use_id : null;
    if (id === null) this.issue('fail', 'TOOL_RESULT_ID_INVALID', observed.line);
    let textBytes = 0; let measured = true;
    if (typeof block.content === 'string') textBytes = bytes(block.content);
    else if (Array.isArray(block.content)) {
      for (const part of block.content) {
        if (object(part) && part.type === 'text' && typeof part.text === 'string') textBytes += bytes(part.text);
        else measured = false;
      }
    } else measured = false;
    if (!measured) this.issue('fail', 'UNKNOWN_TOOL_RESULT_CONTENT_TYPE', observed.line, { toolUseId: metadata(id) });
    if (textBytes > TOOL_TEXT_CAP_BYTES) this.issue('fail', 'TOOL_TEXT_CAP_EXCEEDED', observed.line, { toolUseId: metadata(id), measuredTextUtf8Bytes: textBytes });
    if (own(block, 'is_error') && typeof block.is_error !== 'boolean') this.issue('fail', 'TOOL_RESULT_ERROR_FLAG_INVALID', observed.line);
    const serialized = JSON.stringify(block);
    const record = { ...observed, toolUseId: metadata(id), textUtf8Bytes: measured ? textBytes : null,
      measuredKnownTextUtf8Bytes: textBytes, textMeasurementComplete: measured,
      serializedToolResultUtf8Bytes: bytes(serialized), serializedToolResultSha256: sha256(serialized),
      isError: typeof block.is_error === 'boolean' ? block.is_error : null,
      replayMarked: raw.isReplay === true, duplicateOfLine: null };
    const signature = fingerprint(block);
    if (id !== null && this.results.has(id)) {
      const previous = this.results.get(id);
      if (signature === previous.signature) {
        this.counts.duplicateToolResultOccurrences += 1; record.duplicateOfLine = previous.record.line;
      } else this.issue('fail', 'CONFLICTING_TOOL_RESULT_ID', observed.line, { toolUseId: metadata(id) });
    } else if (id !== null) this.results.set(id, { signature, record });
    this.resultOccurrences.push(record);
  }
  finalRecord(raw, observed) {
    this.counts.finalResultOccurrences += 1;
    const id = typeof raw.uuid === 'string' && raw.uuid ? raw.uuid : null;
    if (!id) this.issue('incomplete', 'FINAL_RECORD_ID_MISSING', observed.line);
    const signature = replayInvariant(raw);
    const key = id ?? 'missing:' + signature;
    const previous = this.finalIds.get(key);
    if (previous) {
      if (previous.signature === signature) this.counts.duplicateFinalResultOccurrences += 1;
      else { this.finalConflict = true; this.issue('fail', 'CONFLICTING_FINAL_RESULT_ID', observed.line); }
      return;
    }
    this.finalIds.set(key, { signature });
    const projected = { ...observed, uuid: metadata(id), sessionId: metadata(raw.session_id),
      subtype: metadata(raw.subtype), isError: typeof raw.is_error === 'boolean' ? raw.is_error : null,
      replayMarked: raw.isReplay === true };
    this.finalRecords.push(projected);
    if (raw.isReplay !== true) this.selectedFinal = { raw, projected };
  }
  numeric(source, key, line, integer = true) {
    if (!object(source) || source[key] === undefined || source[key] === null) return null;
    const value = source[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && (!integer || Number.isSafeInteger(value))) return value;
    this.issue('fail', 'INVALID_FINAL_NUMERIC_FIELD', line, { field: key }); return null;
  }
  usage() {
    const selected = this.finalConflict ? null : this.selectedFinal;
    const raw = selected?.raw; const line = selected?.projected.line ?? null;
    const value = raw?.usage;
    if (!object(value)) this.issue('incomplete', 'FINAL_USAGE_UNAVAILABLE', line);
    const inputTokens = this.numeric(value, 'input_tokens', line);
    const outputTokens = this.numeric(value, 'output_tokens', line);
    if (object(value) && (inputTokens === null || outputTokens === null)) this.issue('incomplete', 'FINAL_USAGE_INCOMPLETE', line);
    const perModel = object(raw?.modelUsage) ? Object.entries(raw.modelUsage).map(([name, usage]) => ({
      model: metadata(name), inputTokens: this.numeric(usage, 'inputTokens', line), outputTokens: this.numeric(usage, 'outputTokens', line),
      cacheReadInputTokens: this.numeric(usage, 'cacheReadInputTokens', line), cacheCreationInputTokens: this.numeric(usage, 'cacheCreationInputTokens', line),
      reportedCostEstimateUsd: this.numeric(usage, 'costUSD', line, false),
    })) : null;
    return { availability: !object(value) ? 'unavailable' : inputTokens === null || outputTokens === null ? 'partial' : 'available',
      sourceLine: line, sourceResultUuid: selected?.projected.uuid ?? null,
      scope: 'Selected final result only; no inferred session, subagent or invocation total.',
      inputTokens, outputTokens,
      cacheReadInputTokens: this.numeric(value, 'cache_read_input_tokens', line),
      cacheCreationInputTokens: this.numeric(value, 'cache_creation_input_tokens', line),
      cacheCreationBreakdown: {
        ephemeral5mInputTokens: this.numeric(value?.cache_creation, 'ephemeral_5m_input_tokens', line),
        ephemeral1hInputTokens: this.numeric(value?.cache_creation, 'ephemeral_1h_input_tokens', line),
      },
      perModel, reportedCostEstimateUsd: this.numeric(raw, 'total_cost_usd', line, false),
      costMeaning: 'Client-reported estimate, not actual billing; may include restored session history.',
      tokenTotalsSummed: false,
    };
  }
  finish(source) {
    if (this.counts.parsedRecords === 0) this.issue('incomplete', 'NO_PARSED_EVENTS');
    if (!this.init) this.issue('incomplete', 'INIT_RECORD_MISSING');
    if (!this.selectedFinal) this.issue('incomplete', 'FINAL_RESULT_MISSING');
    if (this.rawInit?.session_id && [...this.sessions].some(id => id !== this.rawInit.session_id)) this.issue('fail', 'SESSION_ID_MISMATCH');
    for (const [id, entry] of this.results) if (!this.uses.has(id)) this.issue('incomplete', 'ORPHAN_TOOL_RESULT', entry.record.line, { toolUseId: metadata(id) });
    for (const [id, entry] of this.uses) {
      if (entry.record.classification !== 'declared_non_io' && !this.results.has(id)) this.issue('incomplete', 'TOOL_RESULT_MISSING', entry.record.firstObservation.line, { toolUseId: metadata(id) });
      if (Array.isArray(this.rawInit?.tools) && !this.rawInit.tools.includes(entry.rawName)) this.issue('fail', 'INVOKED_TOOL_NOT_ADVERTISED', entry.record.firstObservation.line, { toolUseId: metadata(id) });
    }
    for (const [id, partial] of this.partialTools) {
      if (!this.uses.has(id)) this.issue('incomplete', 'PARTIAL_TOOL_WITHOUT_COMPLETE_RECORD', partial.line, { toolUseId: metadata(id) });
      else if (this.uses.get(id).rawName !== partial.name) this.issue('fail', 'PARTIAL_FULL_TOOL_NAME_MISMATCH', partial.line, { toolUseId: metadata(id) });
    }
    const final = this.finalConflict ? null : this.selectedFinal;
    const unfinishedTail = final ? this.semanticRecords.filter(record => record.line > final.projected.line) : [];
    if (unfinishedTail.length) this.issue('incomplete', 'LIVE_EVENTS_AFTER_FINAL_RESULT', unfinishedTail[0].line, { occurrences: unfinishedTail.length });
    if (final?.raw.is_error === true || (typeof final?.raw.subtype === 'string' && final.raw.subtype !== 'success')) this.issue('fail', 'CLIENT_RESULT_ERROR', final.projected.line);
    if (final && (typeof final.raw.is_error !== 'boolean' || typeof final.raw.subtype !== 'string')) this.issue('incomplete', 'FINAL_OUTCOME_UNAVAILABLE', final.projected.line);
    const usage = this.usage();
    const rows = [...this.uses.values()].map(entry => entry.record);
    const uniqueResults = [...this.results.values()].map(entry => entry.record);
    const measurable = this.resultOccurrences.every(row => row.textMeasurementComplete);
    const unmatched = this.issues.some(issue => ['TOOL_RESULT_MISSING', 'ORPHAN_TOOL_RESULT'].includes(issue.code));
    const status = this.issues.some(issue => issue.severity === 'fail') ? 'fail' : this.issues.some(issue => issue.severity === 'incomplete') ? 'incomplete' : 'pass';
    const maxText = this.resultOccurrences.length && measurable ? this.resultOccurrences.reduce((maximum, row) => Math.max(maximum, row.textUtf8Bytes), 0) : null;
    return { schemaVersion: 1, analyzer: 'shift-claude-stream-observer-proposal', status,
      policy: { expectedClientVersion: EXPECTED_CLIENT_VERSION, allowedIoTools: [...IO_TOOLS],
        allowEndConversation: this.options.allowEndConversation, endConversationMeaning: 'Caller-declared non-I/O exception; semantics are not proved by its name.',
        checkAdvertisedToolSurface: true, toolTextCapBytes: TOOL_TEXT_CAP_BYTES,
        capBasis: 'Sum of decoded UTF-8 text bytes in one user tool_result.content occurrence.',
        serializedMetricMeaning: 'UTF-8 bytes of JSON.stringify(parsed tool_result); not MCP CallToolResult size or original wire size.' },
      source: { ...source, ...this.counts, eventCounts: this.eventCounts },
      init: this.init, assistantModels: [...this.assistantModels].map(metadata),
      counts: { sourceCommandCount: this.options.sourceCommandCount,
        sourceCommandCountBasis: this.options.sourceCommandCount === null ? 'unavailable; not inferred from transcript' : 'externally supplied; not verified by this analyzer',
        modelToolCallUniqueIds: this.uses.size, modelToolUseOccurrences: this.counts.toolUseOccurrences,
        measureIoUniqueIds: rows.filter(row => row.classification === 'measure_io').length,
        declaredNonIoUniqueIds: rows.filter(row => row.classification === 'declared_non_io').length,
        toolResultUniqueIds: this.results.size, toolResultOccurrences: this.counts.toolResultOccurrences,
        backendDispatchCount: null, backendCountBasis: 'Requires the separate gateway audit; cannot be inferred here.',
        assistantUsageRecords: this.counts.assistantUsageRecords, assistantUsageUniqueMessageIds: this.usageMessageIds.size },
      byteMetrics: {
        observedToolTextUtf8Bytes: measurable ? this.resultOccurrences.reduce((sum, row) => sum + row.textUtf8Bytes, 0) : null,
        uniqueToolTextUtf8Bytes: measurable && !unmatched ? uniqueResults.reduce((sum, row) => sum + row.textUtf8Bytes, 0) : null,
        measuredKnownToolTextUtf8Bytes: this.resultOccurrences.reduce((sum, row) => sum + row.measuredKnownTextUtf8Bytes, 0),
        serializedToolResultUtf8Bytes: this.resultOccurrences.reduce((sum, row) => sum + row.serializedToolResultUtf8Bytes, 0),
        maxToolTextUtf8Bytes: maxText, everyObservedContentMeasurable: measurable,
        capStatus: this.issues.some(issue => issue.code === 'TOOL_TEXT_CAP_EXCEEDED') ? 'fail' : !this.resultOccurrences.length || !measurable || unmatched ? 'unavailable' : 'pass',
        toolResultErrorOccurrences: this.resultOccurrences.filter(row => row.isError === true).length,
      },
      timing: { firstTool: this.firstTool,
        firstToolTimestampMissing: this.firstTool === null || (this.firstTool.receivedAt === null && this.firstTool.eventReportedAt === null),
        firstToolElapsedMsMissing: this.firstTool?.elapsedMs == null,
        firstToolBasis: 'First complete assistant.tool_use occurrence in input order; not semantic correctness or backend start.',
        firstCorrectAction: null, firstCorrectActionAvailability: 'unavailable; requires semantic review',
      },
      finalResults: { records: this.finalRecords, selected: final?.projected ?? null, unfinishedSemanticTailCount: unfinishedTail.length,
        selectionRule: 'Last unique non-replay final record. Identical replay records do not replace a later unique result. No totals are summed.' },
      clientOutcome: { reportedSuccess: final && typeof final.raw.subtype === 'string' && typeof final.raw.is_error === 'boolean' ? final.raw.subtype === 'success' && final.raw.is_error === false : null,
        operationCorrectness: null, operationCorrectnessAvailability: 'Not determined from model text or result status.' },
      usage, toolUses: rows, toolResults: this.resultOccurrences, issues: this.issues,
      confidentiality: { rawTranscriptIncluded: false, toolInputIncluded: false, toolContentIncluded: false, authMetadataIncluded: false },
    };
  }
}

export function analyzeJsonl(input, options = {}) {
  if (typeof input !== 'string' && !Buffer.isBuffer(input)) throw new ObserverError('INPUT_TYPE_INVALID');
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input, 'utf8');
  const analyzer = new Analyzer(options);
  const source = { inputBytes: buffer.length, inputSha256: sha256(buffer),
    finalNewlineMissing: buffer.length > 0 && buffer[buffer.length - 1] !== 10 };
  if (buffer.length > MAX_INPUT_BYTES) { analyzer.issue('fail', 'INPUT_TOO_LARGE'); return analyzer.finish(source); }
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buffer); }
  catch { analyzer.issue('fail', 'INVALID_UTF8'); return analyzer.finish(source); }
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  for (let index = 0; index < lines.length; index += 1) analyzer.line(lines[index], index + 1);
  return analyzer.finish(source);
}

export function compactSummary(report, artifact = null) {
  return { schemaVersion: 1, status: report.status,
    initObserved: report.init !== null, finalResultObserved: report.finalResults.selected !== null,
    sourceCommandCount: report.counts.sourceCommandCount, modelToolCallUniqueIds: report.counts.modelToolCallUniqueIds,
    modelToolUseOccurrences: report.counts.modelToolUseOccurrences, backendDispatchCount: null,
    toolResultOccurrences: report.counts.toolResultOccurrences,
    maxToolTextUtf8Bytes: report.byteMetrics.maxToolTextUtf8Bytes, toolTextCapStatus: report.byteMetrics.capStatus,
    usageAvailability: report.usage.availability, inputTokens: report.usage.inputTokens, outputTokens: report.usage.outputTokens,
    reportedCostEstimateUsd: report.usage.reportedCostEstimateUsd,
    firstToolElapsedMs: report.timing.firstTool?.elapsedMs ?? null,
    firstToolTimestampMissing: report.timing.firstToolTimestampMissing, firstCorrectAction: null,
    issueCount: report.issues.length, issueCodes: [...new Set(report.issues.map(issue => issue.code))].slice(0, 8),
    ...(artifact ? { report: artifact } : {}),
  };
}
