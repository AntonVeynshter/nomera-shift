#!/usr/bin/env node
// Offline analysis only. No subprocess, network, task lookup, or workload execution.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const BYTE_LIMIT = 2048;
export const GATEWAY_FORMAT_SHA256 = '3b26962d71c0436aa41983942ab3e64b1528fbf5c974243ad79a84893baa8409';
const MAX_INPUT_BYTES = 64 * 1024 * 1024;
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const bytes = value => Buffer.byteLength(value, 'utf8');
const validBytes = value => Number.isSafeInteger(value) && value >= 0;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const pick = (value, keys) => Object.fromEntries(keys.filter(k => Object.hasOwn(value ?? {}, k)).map(k => [k, value[k]]));
const sum = (rows, key) => rows.length && rows.every(r => validBytes(r[key])) ? rows.reduce((n, r) => n + r[key], 0) : null;
const maximum = (rows, key) => rows.length && rows.every(r => validBytes(r[key])) ? Math.max(...rows.map(r => r[key])) : null;
const fail = code => { throw new Error(code); };

function readBoundedRegular(file, limit, prefix) {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.isSymbolicLink()) fail(prefix + '_FILE_REFUSED');
  if (st.size > limit) fail(prefix + '_TOO_LARGE');
  const data = fs.readFileSync(file);
  if (data.length > limit) fail(prefix + '_TOO_LARGE');
  return data;
}

function pointer(value, ref) {
  if (typeof ref !== 'string' || (ref !== '' && !ref.startsWith('/'))) fail('INVALID_CLOSURE_POINTER');
  for (const part of ref === '' ? [] : ref.slice(1).split('/')) {
    if (/~(?![01])/u.test(part)) fail('INVALID_CLOSURE_POINTER');
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return { found: false };
    value = value[key];
  }
  return { found: true, value };
}

function rdcMeasure(value) {
  const text = typeof value === 'string' ? value : (value.content ?? []).filter(x => x.type === 'text').map(x => x.text ?? '').join('\n');
  const serialized = JSON.stringify(value);
  return { textUtf8Bytes: bytes(text), serializedResultUtf8Bytes: bytes(serialized), serializedSha256: hash(serialized), textCapExceeded: bytes(text) > BYTE_LIMIT, serializedCapExceeded: bytes(serialized) > BYTE_LIMIT };
}
function summarizeRdc(rows) {
  return {
    count: rows.length, textUtf8Bytes: sum(rows, 'textUtf8Bytes'), serializedResultUtf8Bytes: sum(rows, 'serializedResultUtf8Bytes'),
    maxTextUtf8Bytes: maximum(rows, 'textUtf8Bytes'), maxSerializedResultUtf8Bytes: maximum(rows, 'serializedResultUtf8Bytes'),
    textCapExceededRows: rows.filter(r => r.textCapExceeded).map(r => r.seq), serializedCapExceededRows: rows.filter(r => r.serializedCapExceeded).map(r => r.seq),
    mismatchingRecordedRows: rows.filter(r => !r.matchesRecorded).map(r => r.seq)
  };
}
function initiatorReport(journal, end) {
  if (!Array.isArray(journal.records)) fail('INITIATOR_SCHEMA_INVALID');
  const before = journal.records.map(r => ({
    seq: r.seq, tool: r.tool, utc: r.utc, ...rdcMeasure(r.raw_result),
    recordedTextUtf8Bytes: r.utf8_text_bytes, recordedSerializedResultUtf8Bytes: r.serialized_result_bytes,
    recordedTextCapExceeded: r.text_cap_exceeded, recordedSerializedCapExceeded: r.serialized_cap_exceeded
  }));
  for (const r of before) r.matchesRecorded = r.textUtf8Bytes === r.recordedTextUtf8Bytes && r.serializedResultUtf8Bytes === r.recordedSerializedResultUtf8Bytes && r.textCapExceeded === r.recordedTextCapExceeded && r.serializedCapExceeded === r.recordedSerializedCapExceeded;
  const publication = {
    seq: before.length + 1, tool: 'mcp__codex_apps__remote_desktop_commander_write_file', utc: end.reportedFinalJournalPublicationUtc,
    ...rdcMeasure(end.finalPublicationRaw), recordedTextUtf8Bytes: end.reportedPublicationTextBytes, recordedSerializedResultUtf8Bytes: end.reportedPublicationSerializedBytes
  };
  publication.matchesRecorded = publication.textUtf8Bytes === publication.recordedTextUtf8Bytes && publication.serializedResultUtf8Bytes === publication.recordedSerializedResultUtf8Bytes;
  return { journalSummary: journal.summary, beforePublication: summarizeRdc(before), publication, allRdcCallsIncludingPublication: summarizeRdc([...before, publication]), rows: before };
}

function pairProjection(row) {
  const out = pick(row, ['call', 'tool', 'toolUseId', 'requestLine', 'resultLine', 'gatewayRecordedTextBytes', 'gatewayRecordedSerializedBytes', 'gatewayRecordedSha256', 'nativeTextUtf8Bytes', 'nativeSerializedToolResultUtf8Bytes', 'nativeSerializedSha256', 'textDifferenceNativeMinusGateway', 'gatewayHashRecoveredFromNative', 'gatewayIsErrorRecovered', 'nativeIsError', 'unresolvedBoundary']);
  if (row.rawReconstruction) out.rawReconstruction = pick(row.rawReconstruction, ['hashMatchesAudit', 'serializedBytes', 'textBytes', 'sha256', 'gatewayIsError']);
  if (row.transformation) {
    out.transformation = pick(row.transformation, ['nativeContentType', 'exactEqual', 'trimEqual', 'trimEndEqual', 'gatewayLeadingCodepoints', 'nativeLeadingCodepoints', 'gatewayTrailingCodepoints', 'nativeTrailingCodepoints']);
    for (const key of ['gatewayText', 'nativeText']) if (typeof row.transformation[key] === 'string') out.transformation[key + 'Sha256'] = hash(row.transformation[key]);
  }
  return out;
}
// Stable scalar/hash projection of the established byte audit; excludes generated paths/times.
export function comparisonProjection(report) {
  return {
    initiator: report.initiator ?? null,
    successor: report.successor ? {
      count: report.successor.count,
      gateway: pick(report.successor.gateway, ['textUtf8Bytes', 'serializedCallToolResultUtf8Bytes', 'maxTextUtf8Bytes', 'maxSerializedCallToolResultUtf8Bytes', 'cap']),
      native: pick(report.successor.native, ['textUtf8Bytes', 'serializedToolResultUtf8Bytes', 'maxTextUtf8Bytes', 'maxSerializedToolResultUtf8Bytes', 'serializedOver2048Calls']),
      nativeGatewayTextDifferences: report.successor.nativeGatewayTextDifferences.map(pairProjection),
      unresolvedGatewayHashes: report.successor.unresolvedGatewayHashes,
      pairs: report.successor.pairs.map(pairProjection)
    } : null,
    clientTelemetry: report.clientTelemetry ? pick(report.clientTelemetry, ['rateLimitEvents', 'finalResults']) : null
  };
}
function differences(a, b, prefix = '', result = []) {
  if (result.length >= 100) return result;
  if (same(a, b)) return result;
  if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
    for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) differences(a[key], b[key], prefix + '/' + key, result);
  } else result.push(prefix || '/');
  return result;
}
function clearFullTotals(report) {
  const s = report.successor;
  if (!s) return;
  report.observedPartial ??= { scope: 'Values derived before all completeness gates; not full-run totals or compliance.', correlatedRowCount: s.pairs.length, gateway: { ...s.gateway }, native: { ...s.native }, gatewayBoundary: { ...report.gatewayBoundary } };
  if (report.initiator) { report.observedPartial.initiator = report.initiator; report.initiator = null; }
  s.count = null;
  for (const key of ['textUtf8Bytes', 'serializedCallToolResultUtf8Bytes', 'maxTextUtf8Bytes', 'maxSerializedCallToolResultUtf8Bytes']) s.gateway[key] = null;
  for (const key of ['textUtf8Bytes', 'serializedToolResultUtf8Bytes', 'maxTextUtf8Bytes', 'maxSerializedToolResultUtf8Bytes', 'serializedOver2048Calls']) s.native[key] = null;
  report.gatewayBoundary.compliant = null;
  report.gatewayBoundary.violatedCalls = null;
}

export function analyze(manifest) {
  const report = {
    schema: 'shift.postrun-byte-audit.v1', createdUtc: new Date().toISOString(), label: manifest?.label ?? null,
    status: 'unavailable', complete: false, scope: 'Offline correlation of explicitly pinned captured data. No task acceptance, actual-start count, or live process claim.',
    sources: [], issues: [], inputsUnchanged: null, captureClosure: { status: 'unavailable' }, counts: null,
    countsScope: 'Observed captured records; full scope is established only when complete is true.', nativeToolNames: null, observedPartial: null,
    initiator: null, successor: null, clientTelemetry: null, gatewayBoundary: { cap: BYTE_LIMIT, compliant: null }, calibration: null
  };
  const snapshots = new Map();
  let referenceProjection = null;
  const issue = (code, detail) => report.issues.push({ code, ...(detail === undefined ? {} : { detail }) });
  function read(role, ref) {
    if (snapshots.has(role)) return snapshots.get(role).data;
    if (!ref || typeof ref.path !== 'string' || !path.isAbsolute(ref.path) || !/^[a-f0-9]{64}$/u.test(ref.sha256 ?? '')) fail('INPUT_REF_INVALID');
    const data = readBoundedRegular(ref.path, MAX_INPUT_BYTES, 'INPUT');
    const pin = { role, path: ref.path, bytes: data.length, sha256: hash(data), expectedSha256: ref.sha256 };
    report.sources.push(pin);
    if (pin.sha256 !== ref.sha256 || (ref.bytes !== undefined && ref.bytes !== data.length)) fail('INPUT_PIN_MISMATCH');
    snapshots.set(role, { ref, data, pin });
    return data;
  }
  const json = (role, ref) => JSON.parse(read(role, ref).toString('utf8').replace(/^\uFEFF/u, ''));
  function jsonl(role, ref) {
    const data = read(role, ref), text = data.toString('utf8');
    if (!Buffer.from(text).equals(data)) issue('INVALID_UTF8', role);
    if (!text.endsWith('\n')) issue('MISSING_FINAL_NEWLINE', role);
    if (text.split(/\r?\n/u).slice(0, -1).some(line => !line)) issue('BLANK_JSONL_RECORD', role);
    return text.split(/\r?\n/u).filter(Boolean).map((line, index) => ({ line: index + 1, ...JSON.parse(line) }));
  }
  try {
    if (manifest?.schema !== 1 || typeof manifest.label !== 'string' || !manifest.label || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(manifest.sessionId ?? '') || !manifest.inputs || !Array.isArray(manifest.rawResults ?? [])) fail('MANIFEST_INVALID');
    const toolNames = manifest.toolNames;
    if (!toolNames || Object.keys(toolNames).length !== 2 || ['execute', 'page'].some(key => typeof toolNames[key] !== 'string' || !toolNames[key] || /\s/u.test(toolNames[key]) || toolNames[key].length > 256) || toolNames.execute === toolNames.page) fail('TOOL_NAME_MAPPING_INVALID');
    report.nativeToolNames = { ...toolNames };
    const inputs = manifest.inputs;
    for (const role of ['gatewaySource', 'gatewayAudit', 'nativeEvents']) if (!inputs[role]) fail('REQUIRED_INPUT_MISSING');
    if (inputs.gatewaySource.sha256 !== GATEWAY_FORMAT_SHA256) fail('UNSUPPORTED_GATEWAY_FORMAT');
    read('gatewaySource', inputs.gatewaySource);
    const audit = jsonl('gatewayAudit', inputs.gatewayAudit), native = jsonl('nativeEvents', inputs.nativeEvents);
    const starts = audit.filter(r => r.event === 'session.start'), closes = audit.filter(r => r.event === 'session.close');
    if (starts.length !== 1 || starts[0]?.session !== manifest.sessionId || audit[0]?.event !== 'session.start') issue('GATEWAY_START_INCONSISTENT');
    if (closes.length !== 1 || audit.at(-1)?.event !== 'session.close') issue('GATEWAY_CLOSE_MISSING_OR_INCONSISTENT');
    const uses = [], results = [];
    for (const r of native) {
      const e = r.event;
      if (e?.type === 'assistant') for (const b of e.message?.content ?? []) if (b.type === 'tool_use') uses.push({ line: r.line, receivedAt: r.receivedAt, elapsedMs: r.elapsedMs, toolUseId: b.id, name: b.name, input: b.input });
      if (e?.type === 'user') for (const b of e.message?.content ?? []) if (b.type === 'tool_result') results.push({ line: r.line, receivedAt: r.receivedAt, elapsedMs: r.elapsedMs, block: b });
    }
    const calls = audit.filter(r => r.event === 'tool.call'), delivered = audit.filter(r => r.event === 'tool.result');
    const dispatches = audit.filter(r => r.event === 'backend.dispatch');
    report.counts = { nativeToolUses: uses.length, nativeToolResults: results.length, gatewayCalls: calls.length, gatewayResults: delivered.length, backendDispatches: dispatches.length };
    if (new Set([uses.length, results.length, calls.length, delivered.length]).size !== 1) issue('COUNT_MISMATCH', report.counts);
    if (calls.some((r, i) => r.call !== i + 1)) issue('CALL_SEQUENCE_INVALID');
    if (new Set(uses.map(r => r.toolUseId)).size !== uses.length || uses.some(r => typeof r.toolUseId !== 'string' || !r.toolUseId)) issue('NATIVE_USE_ID_INVALID_OR_DUPLICATE');
    if (new Set(results.map(r => r.block.tool_use_id)).size !== results.length) issue('NATIVE_RESULT_ID_DUPLICATE');
    if (new Set(delivered.map(r => r.call)).size !== delivered.length) issue('GATEWAY_RESULT_DUPLICATE');
    if (closes.length === 1 && (closes[0].model_tool_calls !== calls.length || closes[0].backend_dispatches !== dispatches.length)) issue('GATEWAY_CLOSE_COUNTER_MISMATCH');
    const resultById = new Map(results.map(r => [r.block.tool_use_id, r]));
    const rawRefs = new Map();
    for (const ref of manifest.rawResults ?? []) {
      if (!Number.isSafeInteger(ref.call) || ref.call < 1 || rawRefs.has(ref.call)) fail('RAW_REF_INVALID_OR_DUPLICATE');
      rawRefs.set(ref.call, ref);
      read('raw:' + ref.call, ref);
    }
    const pairs = [];
    for (let i = 0; i < calls.length; i++) {
      const call = calls[i], use = uses[i], result = use ? resultById.get(use.toolUseId) : null, g = delivered.find(r => r.call === call.call);
      if (!use || !result || !g) { issue('RESULT_OR_USE_MISSING', call.call); continue; }
      if (!Object.hasOwn(toolNames, call.name) || toolNames[call.name] !== use.name) issue('NATIVE_TOOL_NAME_MISMATCH', call.call);
      if (use.input === undefined || hash(JSON.stringify(use.input)) !== call.arguments_sha256) issue('REQUEST_HASH_MISMATCH', call.call);
      const c = result.block.content;
      if (!(typeof c === 'string' || (Array.isArray(c) && c.every(x => x?.type === 'text' && typeof x.text === 'string')))) { issue('NATIVE_CONTENT_UNSUPPORTED', call.call); continue; }
      const text = (typeof c === 'string' ? [c] : c.filter(x => x.type === 'text').map(x => x.text)).join('');
      const nativeSerialized = JSON.stringify(result.block);
      const wrapTry = [false, true].map(isError => {
        const content = typeof c === 'string' ? [{ type: 'text', text: c }] : c;
        const serialized = JSON.stringify({ content, isError });
        return { isError, serializedBytes: bytes(serialized), sha256: hash(serialized), matches: g.delivered_sha256 === hash(serialized) };
      });
      const match = wrapTry.find(x => x.matches);
      const row = {
        call: call.call, tool: call.name, toolUseId: use.toolUseId, requestLine: use.line, resultLine: result.line,
        gatewayRecordedTextBytes: g.delivered_text_bytes, gatewayRecordedSerializedBytes: g.delivered_serialized_bytes, gatewayRecordedSha256: g.delivered_sha256,
        nativeTextUtf8Bytes: bytes(text), nativeSerializedToolResultUtf8Bytes: bytes(nativeSerialized), nativeSerializedSha256: hash(nativeSerialized),
        textDifferenceNativeMinusGateway: validBytes(g.delivered_text_bytes) ? bytes(text) - g.delivered_text_bytes : null,
        gatewayHashRecoveredFromNative: !!match, gatewayIsErrorRecovered: match?.isError ?? null, nativeIsError: result.block.is_error ?? null
      };
      if (!validBytes(g.delivered_text_bytes) || !validBytes(g.delivered_serialized_bytes) || !/^[a-f0-9]{64}$/u.test(g.delivered_sha256 ?? '')) issue('GATEWAY_METRIC_INVALID', call.call);
      if (match && (match.serializedBytes !== g.delivered_serialized_bytes || bytes(text) !== g.delivered_text_bytes)) issue('RECOVERED_GATEWAY_SIZE_MISMATCH', call.call);
      if (!match) {
        const ref = rawRefs.get(call.call);
        if (call.name === 'execute' && g.more === false && g.page === 1 && ref) {
          const raw = json('raw:' + call.call, ref);
          const so = Buffer.from(raw.stdout, 'base64'), se = Buffer.from(raw.stderr, 'base64');
          const dispatch = dispatches.filter(r => r.call === call.call);
          if (raw.encoding !== 'base64' || raw.call !== call.call || dispatch.length !== 1 || raw.backend_dispatch !== dispatch[0].backend_dispatch || raw.capture_truncated || raw.drain_incomplete || so.toString('base64') !== raw.stdout || se.toString('base64') !== raw.stderr || raw.captured_bytes !== so.length + se.length || raw.observed?.stdout !== so.length || raw.observed?.stderr !== se.length || hash(so) !== raw.stdout_sha256 || hash(se) !== raw.stderr_sha256) {
            issue('RAW_STREAM_INCOMPLETE_OR_INCONSISTENT', call.call);
            row.unresolvedBoundary = true;
          } else {
            const header = 'exit=' + (raw.code ?? 'unknown') + ' signal=' + (raw.signal ?? '-') + ' timeout=' + raw.timed_out + ' error=' + (raw.execution_error ?? '-') + ' captured=' + raw.captured_bytes + ' observed=' + (raw.observed.stdout + raw.observed.stderr) + ' truncated=' + raw.capture_truncated + ' drain_incomplete=' + raw.drain_incomplete;
            const exact = header + '\npage=1\n[stdout]\n' + so.toString('utf8') + '\n[stderr]\n' + se.toString('utf8');
            const recovered = { content: [{ type: 'text', text: exact }], isError: raw.code !== 0 || raw.timed_out || !!raw.execution_error };
            const serialized = JSON.stringify(recovered);
            row.rawReconstruction = { rawPath: ref.path, hashMatchesAudit: hash(serialized) === g.delivered_sha256, serializedBytes: bytes(serialized), textBytes: bytes(exact), sha256: hash(serialized), gatewayIsError: recovered.isError };
            if (!row.rawReconstruction.hashMatchesAudit) issue('RAW_RECONSTRUCTION_MISMATCH', call.call);
            if (bytes(serialized) !== g.delivered_serialized_bytes || bytes(exact) !== g.delivered_text_bytes) issue('RECONSTRUCTED_GATEWAY_SIZE_MISMATCH', call.call);
            row.transformation = {
              nativeContentType: typeof c, exactEqual: text === exact, trimEqual: text === exact.trim(), trimEndEqual: text === exact.trimEnd(),
              gatewayLeadingCodepoints: [...exact.slice(0, 12)].map(x => x.codePointAt(0)), nativeLeadingCodepoints: [...text.slice(0, 12)].map(x => x.codePointAt(0)),
              gatewayTrailingCodepoints: [...exact.slice(-20)].map(x => x.codePointAt(0)), nativeTrailingCodepoints: [...text.slice(-20)].map(x => x.codePointAt(0)), gatewayText: exact, nativeText: text
            };
            if (!row.transformation.exactEqual && !row.transformation.trimEqual && !row.transformation.trimEndEqual) {
              issue('CLIENT_TRANSFORMATION_UNSUPPORTED', call.call);
              row.unresolvedBoundary = true;
            }
          }
        } else row.unresolvedBoundary = true;
      }
      if (!row.gatewayHashRecoveredFromNative && !row.rawReconstruction?.hashMatchesAudit) issue('GATEWAY_HASH_UNRESOLVED', call.call);
      pairs.push(row);
    }
    const completePairs = report.issues.length === 0 && pairs.length === calls.length && uses.length === calls.length && results.length === calls.length && delivered.length === calls.length;
    const gatewayMetric = key => completePairs ? sum(pairs, key) : null;
    const nativeMetric = key => completePairs ? sum(pairs, key) : null;
    report.successor = {
      count: pairs.length,
      gateway: { textUtf8Bytes: gatewayMetric('gatewayRecordedTextBytes'), serializedCallToolResultUtf8Bytes: gatewayMetric('gatewayRecordedSerializedBytes'), maxTextUtf8Bytes: completePairs ? maximum(pairs, 'gatewayRecordedTextBytes') : null, maxSerializedCallToolResultUtf8Bytes: completePairs ? maximum(pairs, 'gatewayRecordedSerializedBytes') : null, cap: BYTE_LIMIT },
      native: { textUtf8Bytes: nativeMetric('nativeTextUtf8Bytes'), serializedToolResultUtf8Bytes: nativeMetric('nativeSerializedToolResultUtf8Bytes'), maxTextUtf8Bytes: completePairs ? maximum(pairs, 'nativeTextUtf8Bytes') : null, maxSerializedToolResultUtf8Bytes: completePairs ? maximum(pairs, 'nativeSerializedToolResultUtf8Bytes') : null, serializedOver2048Calls: pairs.filter(r => r.nativeSerializedToolResultUtf8Bytes > BYTE_LIMIT).map(r => r.call) },
      nativeGatewayTextDifferences: pairs.filter(r => Number.isFinite(r.textDifferenceNativeMinusGateway) && r.textDifferenceNativeMinusGateway !== 0),
      unresolvedGatewayHashes: pairs.filter(r => !r.gatewayHashRecoveredFromNative && !r.rawReconstruction?.hashMatchesAudit).map(r => r.call), pairs
    };
    const violations = pairs.filter(r => r.gatewayRecordedTextBytes > BYTE_LIMIT || r.gatewayRecordedSerializedBytes > BYTE_LIMIT).map(r => r.call);
    report.gatewayBoundary = { cap: BYTE_LIMIT, appliesTo: 'Gateway CallToolResult serialized JSON and text independently; native blocks and outer envelopes are separate.', compliant: completePairs && pairs.length && pairs.every(r => validBytes(r.gatewayRecordedTextBytes) && validBytes(r.gatewayRecordedSerializedBytes)) ? violations.length === 0 : null, violatedCalls: violations };
    report.clientTelemetry = {
      rateLimitEvents: native.filter(r => r.event?.type === 'rate_limit_event').map(r => ({ line: r.line, receivedAt: r.receivedAt, elapsedMs: r.elapsedMs, event: r.event })),
      finalResults: native.filter(r => r.event?.type === 'result').map(r => {
        const e = r.event;
        return { line: r.line, receivedAt: r.receivedAt, elapsedMs: r.elapsedMs, type: e.type, subtype: e.subtype, is_error: e.is_error, uuid: e.uuid, session_id: e.session_id, duration_ms: e.duration_ms, duration_api_ms: e.duration_api_ms, num_turns: e.num_turns, stop_reason: e.stop_reason, total_cost_usd: e.total_cost_usd, usage: e.usage, modelUsage: e.modelUsage };
      }),
      interpretation: 'Raw final native metadata; do not sum repeated event usage. Cost is a client estimate, not billing. Rate-limit events alone do not establish quota or throttling.'
    };
    if (!report.clientTelemetry.finalResults.length) issue('NATIVE_FINAL_RESULT_MISSING');
    if (!!inputs.initiatorJournal !== !!inputs.initiatorFinal) fail('INITIATOR_PAIR_REQUIRED');
    if (inputs.initiatorJournal) {
      report.initiator = initiatorReport(json('initiatorJournal', inputs.initiatorJournal), json('initiatorFinal', inputs.initiatorFinal));
      if (report.initiator.allRdcCallsIncludingPublication.mismatchingRecordedRows.length) issue('INITIATOR_RECORDED_METRICS_MISMATCH');
    }
    const closure = manifest.closure;
    if (!closure || !inputs[closure.input] || !Array.isArray(closure.checks) || !closure.checks.length) issue('CAPTURE_CLOSURE_UNAVAILABLE');
    else {
      const receipt = json(closure.input, inputs[closure.input]);
      const checks = closure.checks.map(check => {
        const value = pointer(receipt, check.pointer);
        return { pointer: check.pointer, expected: check.equals, found: value.found, observed: value.found ? value.value : null, matched: value.found && same(value.value, check.equals) };
      });
      report.captureClosure = { status: checks.every(x => x.matched) ? 'verified' : 'unavailable', input: closure.input, checks };
      if (report.captureClosure.status !== 'verified') issue('CAPTURE_CLOSURE_NOT_CONFIRMED');
    }
    // Optional pinned provenance is read, not executed, and never used as a source of live hints.
    for (const [role, ref] of Object.entries(inputs)) if (!snapshots.has(role) && role !== 'referenceReport') read(role, ref);
    if (inputs.referenceReport) {
      referenceProjection = comparisonProjection(json('referenceReport', inputs.referenceReport));
    }
  } catch (error) {
    issue(/^[A-Z_]+$/u.test(error.message ?? '') ? error.message : 'INPUT_OR_SCHEMA_UNAVAILABLE');
  } finally {
    let stable = snapshots.size > 0;
    for (const [role, snapshot] of snapshots) {
      try {
        const data = readBoundedRegular(snapshot.ref.path, MAX_INPUT_BYTES, 'SOURCE');
        if (data.length !== snapshot.pin.bytes || hash(data) !== snapshot.pin.sha256) { stable = false; issue('SOURCE_CHANGED', role); }
      } catch { stable = false; issue('SOURCE_BECAME_UNREADABLE', role); }
    }
    report.inputsUnchanged = snapshots.size ? stable : null;
    report.complete = !!report.successor && report.captureClosure.status === 'verified' && report.inputsUnchanged === true && report.issues.length === 0;
    report.status = report.complete ? 'complete' : report.successor ? 'incomplete' : 'unavailable';
    report.observationScope = report.complete ? 'All correlated, pinned, closed-source records' : 'Observed partial values only; missing portions are unknown';
    if (!report.complete) clearFullTotals(report);
  }
  if (referenceProjection) {
    const observed = comparisonProjection(report);
    report.calibration = { eligible: report.complete, matched: report.complete && same(referenceProjection, observed), referenceProjectionSha256: hash(JSON.stringify(referenceProjection)), observedProjectionSha256: hash(JSON.stringify(observed)), differingPointers: differences(referenceProjection, observed) };
  }
  return report;
}

function outputPath(out, manifest) {
  if (!path.isAbsolute(out)) fail('OUTPUT_ABSOLUTE_REQUIRED');
  const actual = path.join(fs.realpathSync(path.dirname(out)), path.basename(out));
  const normalized = value => process.platform === 'win32' ? value.toLowerCase() : value;
  for (const ref of [...Object.values(manifest.inputs ?? {}), ...(manifest.rawResults ?? [])]) {
    if (typeof ref?.path === 'string' && normalized(path.resolve(ref.path)) === normalized(actual)) fail('OUTPUT_IS_INPUT_REFUSED');
  }
  for (const key of ['gatewayAudit', 'nativeEvents']) {
    if (!manifest.inputs?.[key]?.path) continue;
    const source = fs.realpathSync(path.dirname(manifest.inputs[key].path));
    const relative = path.relative(normalized(source), normalized(actual));
    if (relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))) fail('OUTPUT_INSIDE_CAPTURE_REFUSED');
  }
  return actual;
}
function main(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!['--manifest', '--out'].includes(argv[i]) || !argv[i + 1] || Object.hasOwn(options, argv[i])) fail('ARGUMENTS_INVALID');
    options[argv[i]] = argv[i + 1];
  }
  if (!options['--manifest'] || !options['--out'] || !path.isAbsolute(options['--manifest'])) fail('ARGUMENTS_INVALID');
  const manifestBytes = readBoundedRegular(options['--manifest'], 1024 * 1024, 'MANIFEST');
  const manifest = JSON.parse(manifestBytes.toString('utf8').replace(/^\uFEFF/u, ''));
  const out = outputPath(options['--out'], manifest);
  if (fs.existsSync(out)) fail('OUTPUT_EXISTS');
  const report = analyze(manifest);
  report.manifest = { path: path.resolve(options['--manifest']), bytes: manifestBytes.length, sha256: hash(manifestBytes) };
  if (!readBoundedRegular(options['--manifest'], 1024 * 1024, 'MANIFEST').equals(manifestBytes)) {
    report.complete = false;
    report.status = 'incomplete';
    report.issues.push({ code: 'MANIFEST_CHANGED' });
    clearFullTotals(report);
    if (report.calibration) report.calibration = { eligible: false, matched: false, invalidatedBy: 'MANIFEST_CHANGED', referenceProjectionSha256: report.calibration.referenceProjectionSha256, observedProjectionSha256: null, differingPointers: null };
  }
  const serialized = JSON.stringify(report, null, 2) + '\n';
  fs.writeFileSync(out, serialized, { flag: 'wx', mode: 0o600 });
  const saved = fs.readFileSync(out);
  if (hash(saved) !== hash(serialized)) fail('OUTPUT_VERIFICATION_FAILED');
  let summary = { status: report.status, complete: report.complete, counts: report.counts, gatewayCapCompliant: report.gatewayBoundary.compliant, issues: report.issues.length, calibrationMatched: report.calibration?.matched ?? null, report: out, bytes: saved.length, sha256: hash(saved) };
  let response = JSON.stringify(summary) + '\n';
  if (bytes(response) > BYTE_LIMIT) { summary.report = 'Requested output file'; response = JSON.stringify(summary) + '\n'; }
  if (bytes(response) > BYTE_LIMIT) response = JSON.stringify({ status: report.status, complete: report.complete, report: 'Requested output file', sha256: hash(saved) }) + '\n';
  process.stdout.write(response);
  if (!report.complete || report.calibration?.matched === false) process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { main(process.argv.slice(2)); }
  catch (error) {
    process.stdout.write(JSON.stringify({ status: 'unavailable', complete: false, error: /^[A-Z_]+$/u.test(error.message ?? '') ? error.message : 'REPORT_UNAVAILABLE' }) + '\n');
    process.exitCode = 1;
  }
}
