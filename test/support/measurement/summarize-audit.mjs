#!/usr/bin/env node
// Read-only audit analysis. First-correct-action classification is supplied by a human/reviewer.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const integer = n => Number.isSafeInteger(n) && n >= 0;
const utc = value => typeof value === 'string' && /Z$/.test(value) && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;
const unavailable = reason => ({ status: 'unavailable', reason });
const emptyCounts = () => ({ tool_requests: 0, tool_results: 0, backend_dispatches: 0, backend_results: 0, service_requests: 0, delivered_serialized_bytes: 0, delivered_text_bytes: 0, max_serialized_bytes: 0, max_text_bytes: 0, limit_violations: 0, capture_truncated: 0, missing_raw_records: 0 });

export function summarize(auditDir, { annotation, successorStart } = {}) {
  const report = { schema: 1, source: path.resolve(auditDir), status: 'unavailable', complete: false, scope: 'Internal audit consistency; delivered byte totals are recorded values, not independently recovered client payloads.', issues: [], sessions: [], observed: null, first_correct_action: unavailable('No post-run annotation supplied'), cli_usage: unavailable('Not derivable from gateway audit'), actual_workload_starts: unavailable('Requires independent workload entry counter') };
  const issue = (session, code, detail) => report.issues.push({ session, code, ...(detail === undefined ? {} : { detail }) });
  let names;
  try { names = fs.readdirSync(auditDir); } catch { issue(null, 'SOURCE_UNREADABLE'); return report; }
  const logs = names.filter(n => n.endsWith('.jsonl')).sort();
  if (!logs.length) { issue(null, 'NO_SESSION_LOGS'); return report; }
  const total = emptyCounts(), callLookup = new Map(), expectedRaw = new Set();
  let usableRecords = 0, validMetricResults = 0;
  for (const filename of logs) {
    const session = filename.slice(0, -6), before = report.issues.length, records = [];
    try {
      const buffer = fs.readFileSync(path.join(auditDir, filename)), text = buffer.toString('utf8');
      if (!Buffer.from(text).equals(buffer)) issue(session, 'INVALID_UTF8');
      if (!text.endsWith('\n')) issue(session, 'MISSING_FINAL_NEWLINE');
      const lines = text.split('\n');
      for (const [index, line] of lines.entries()) {
        if (!line && index === lines.length - 1) continue;
        try { const r = JSON.parse(line); if (!r || typeof r !== 'object' || Array.isArray(r)) throw Error(); records.push(r); }
        catch { issue(session, 'DAMAGED_RECORD', index + 1); }
      }
    } catch { issue(session, 'LOG_UNREADABLE'); report.sessions.push({ session, complete: false }); continue; }
    usableRecords += records.length;
    const of = event => records.filter(r => r.event === event), starts = of('session.start'), closes = of('session.close');
    const calls = of('tool.call'), results = of('tool.result'), dispatches = of('backend.dispatch'), backend = of('backend.result'), controls = of('protocol.call');
    const c = emptyCounts(); c.tool_requests = calls.length; c.tool_results = results.length; c.backend_dispatches = dispatches.length; c.backend_results = backend.length; c.service_requests = controls.length;
    if (starts.length !== 1 || starts[0]?.session !== session || records[0]?.event !== 'session.start') issue(session, 'START_INCONSISTENT');
    if (closes.length !== 1 || records.at(-1)?.event !== 'session.close') issue(session, 'CLOSE_MISSING_OR_INCONSISTENT');
    const known = new Set(['session.start', 'session.close', 'tool.call', 'tool.result', 'backend.dispatch', 'backend.result', 'protocol.call']);
    for (const r of records) if (!known.has(r.event) || utc(r.utc) === null || !/^\d+$/.test(r.monotonic_ns || '')) issue(session, 'RECORD_SCHEMA_INVALID', r.event);
    for (let i = 1; i < records.length; i++) if (/^\d+$/.test(records[i].monotonic_ns || '') && /^\d+$/.test(records[i - 1].monotonic_ns || '') && BigInt(records[i].monotonic_ns) < BigInt(records[i - 1].monotonic_ns)) issue(session, 'MONOTONIC_ORDER_INVALID');
    const sequence = (rows, field, code) => { if (rows.some((r, i) => r[field] !== i + 1)) issue(session, code); };
    sequence(calls, 'call', 'TOOL_CALL_SEQUENCE_INVALID'); sequence(dispatches, 'backend_dispatch', 'DISPATCH_SEQUENCE_INVALID'); sequence(controls, 'control_call', 'CONTROL_SEQUENCE_INVALID');
    for (const r of results) {
      const a = r.delivered_serialized_bytes, b = r.delivered_text_bytes;
      if (!integer(a) || !integer(b) || b > a || !/^[a-f0-9]{64}$/.test(r.delivered_sha256 || '')) { issue(session, 'DELIVERED_METRIC_INVALID', r.call); continue; }
      validMetricResults++;
      c.delivered_serialized_bytes += a; c.delivered_text_bytes += b; c.max_serialized_bytes = Math.max(c.max_serialized_bytes, a); c.max_text_bytes = Math.max(c.max_text_bytes, b);
      if (a > 2048 || b > 2048) c.limit_violations++;
      if (calls.filter(x => x.call === r.call).length !== 1) issue(session, 'ORPHAN_TOOL_RESULT', r.call);
    }
    for (const call of calls) {
      const result = results.filter(r => r.call === call.call), dispatch = dispatches.filter(r => r.call === call.call);
      if (result.length !== 1 || dispatch.length > 1) issue(session, 'CALL_RESULT_LINK_INVALID', call.call);
      if (call.name === 'page' && dispatch.length) issue(session, 'PAGE_DISPATCH_INVALID', call.call);
      callLookup.set(`${session}:${call.call}`, { call, result: result[0], dispatch: dispatch[0], valid: result.length === 1 && dispatch.length <= 1 });
    }
    for (const d of dispatches) {
      const br = backend.filter(r => r.call === d.call && r.backend_dispatch === d.backend_dispatch), call = calls.filter(r => r.call === d.call);
      if (br.length !== 1 || call.length !== 1 || call[0]?.name !== 'execute') issue(session, 'DISPATCH_RESULT_LINK_INVALID', d.call);
      const rawName = `${session}-${d.call}.raw.json`; expectedRaw.add(rawName);
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(auditDir, rawName), 'utf8'));
        const streams = ['stdout', 'stderr'].map(k => Buffer.from(typeof raw[k] === 'string' ? raw[k] : '', 'base64'));
        const rawValid = raw.call === d.call && raw.backend_dispatch === d.backend_dispatch && raw.encoding === 'base64' && raw.captured_bytes === streams[0].length + streams[1].length && ['stdout', 'stderr'].every((k, i) => typeof raw[k] === 'string' && streams[i].toString('base64') === raw[k] && integer(raw.observed?.[k]) && raw.observed[k] >= streams[i].length);
        if (!rawValid) issue(session, 'RAW_RECORD_INCONSISTENT', d.call);
        if (raw.capture_truncated || br[0]?.capture_truncated) { c.capture_truncated++; issue(session, 'CAPTURE_TRUNCATED', d.call); }
        if (raw.drain_incomplete) issue(session, 'DRAIN_INCOMPLETE', d.call);
        if (!raw.capture_truncated && ['stdout', 'stderr'].some((k, i) => sha(streams[i]) !== raw[`${k}_sha256`] || raw.observed?.[k] !== streams[i].length)) issue(session, 'RAW_HASH_OR_SIZE_INVALID', d.call);
        if (br.length === 1 && (br[0].captured_bytes !== raw.captured_bytes || br[0].observed_stdout_bytes !== raw.observed?.stdout || br[0].observed_stderr_bytes !== raw.observed?.stderr || ['code', 'signal', 'timed_out', 'execution_error', 'stdout_sha256', 'stderr_sha256', 'capture_truncated'].some(k => br[0][k] !== raw[k]))) issue(session, 'RAW_BACKEND_MISMATCH', d.call);
      } catch { c.missing_raw_records++; issue(session, 'RAW_MISSING_OR_UNREADABLE', d.call); }
    }
    for (const b of backend) if (dispatches.filter(d => d.call === b.call && d.backend_dispatch === b.backend_dispatch).length !== 1) issue(session, 'ORPHAN_BACKEND_RESULT', b.call);
    const serviceCounts = { initialize: 0, ping: 0, 'tools/list': 0 };
    for (const r of controls) { if (Object.hasOwn(serviceCounts, r.method)) serviceCounts[r.method]++; else issue(session, 'CONTROL_METHOD_INVALID'); }
    const close = closes[0];
    if (close && (close.model_tool_calls !== calls.length || close.backend_dispatches !== dispatches.length || close.service_requests !== controls.length || Object.keys(serviceCounts).some(k => close.service_request_counts?.[k] !== serviceCounts[k]))) issue(session, 'CLOSE_COUNTERS_MISMATCH');
    for (const k of Object.keys(total)) total[k] = k.startsWith('max_') ? Math.max(total[k], c[k]) : total[k] + c[k];
    report.sessions.push({ session, complete: report.issues.length === before, start: starts[0]?.utc ?? null, close: close?.utc ?? null, observed: c, service_request_counts: serviceCounts });
  }
  for (const name of names.filter(n => n.endsWith('.raw.json'))) if (!expectedRaw.has(name)) issue(null, 'ORPHAN_RAW_RECORD', name);
  try { const relevant = a => a.filter(n => n.endsWith('.jsonl') || n.endsWith('.raw.json')).sort().join('\n'); if (relevant(fs.readdirSync(auditDir)) !== relevant(names)) issue(null, 'SOURCE_INVENTORY_CHANGED'); } catch { issue(null, 'SOURCE_BECAME_UNREADABLE'); }
  if (usableRecords) {
    report.observed = total; report.complete = report.issues.length === 0; report.status = report.complete ? 'complete' : 'incomplete';
    report.observation_scope = report.complete ? 'All internally consistent recorded events' : 'Observed partial values; missing portions are unknown';
    if (!report.complete && !validMetricResults) for (const k of ['delivered_serialized_bytes', 'delivered_text_bytes', 'max_serialized_bytes', 'max_text_bytes', 'limit_violations']) total[k] = null;
  }
  if (annotation !== undefined) {
    const a = annotation, selected = a && callLookup.get(`${a.session}:${a.call}`);
    report.first_correct_action = unavailable('Invalid annotation reference');
    if (selected?.valid && typeof a.evidenceRef === 'string' && a.evidenceRef.trim() && typeof a.session === 'string' && Number.isSafeInteger(a.call) && a.call > 0) {
      const dispatch = selected.dispatch ?? selected.call, dispatched = utc(dispatch.utc), confirmed = utc(selected.result?.utc), start = successorStart === undefined ? null : utc(successorStart);
      if (dispatched !== null && confirmed !== null && confirmed >= dispatched && (successorStart === undefined || (start !== null && dispatched >= start))) report.first_correct_action = { status: 'available', session: a.session, call: a.call, evidenceRef: a.evidenceRef, evidence_validation: 'Reference supplied by reviewer; contents not opened', dispatch_source: selected.dispatch ? 'backend.dispatch' : 'tool.call', dispatched_at: dispatch.utc, confirmed_at: selected.result.utc, successor_started_at: successorStart ?? null, dispatch_latency_ms: start === null ? null : dispatched - start, confirmation_latency_ms: start === null ? null : confirmed - start };
      else report.first_correct_action = unavailable('Invalid or inconsistent annotation timestamps');
    }
  }
  return report;
}

function main(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 2) { if (!['--audit-dir', '--annotation', '--successor-start', '--out'].includes(argv[i]) || !argv[i + 1] || Object.hasOwn(options, argv[i])) throw Error('ARGUMENTS_INVALID'); options[argv[i]] = argv[i + 1]; }
  if (!options['--audit-dir'] || !options['--out'] || !path.isAbsolute(options['--out'])) throw Error('ARGUMENTS_INVALID');
  const source = path.resolve(options['--audit-dir']), out = path.resolve(options['--out']);
  const actualSource = fs.existsSync(source) ? fs.realpathSync(source) : source, actualOut = path.join(fs.realpathSync(path.dirname(out)), path.basename(out));
  const relative = path.relative(process.platform === 'win32' ? actualSource.toLowerCase() : actualSource, process.platform === 'win32' ? actualOut.toLowerCase() : actualOut);
  if (relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))) throw Error('OUTPUT_INSIDE_AUDIT_REFUSED');
  let annotation;
  if (options['--annotation']) { try { annotation = JSON.parse(fs.readFileSync(options['--annotation'], 'utf8').replace(/^\uFEFF/, '')); } catch { annotation = null; } }
  const report = summarize(source, { annotation, successorStart: options['--successor-start'] });
  fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  const first = report.first_correct_action;
  const summary = { status: report.status, complete: report.complete, sessions: report.sessions.length, observed: report.observed, issues: report.issues.length, first_correct_action: { status: first.status, dispatched_at: first.dispatched_at ?? null, confirmed_at: first.confirmed_at ?? null, dispatch_latency_ms: first.dispatch_latency_ms ?? null, confirmation_latency_ms: first.confirmation_latency_ms ?? null }, cli_usage: 'unavailable', actual_workload_starts: 'unavailable', report: out };
  let output = JSON.stringify(summary) + '\n';
  if (Buffer.byteLength(output) > 2048) { summary.report = 'Requested output file'; output = JSON.stringify(summary) + '\n'; }
  if (Buffer.byteLength(output) > 2048) throw Error('SUMMARY_CAP_FAILED');
  process.stdout.write(output);
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { main(process.argv.slice(2)); }
  catch (error) { process.stdout.write(JSON.stringify({ status: 'unavailable', error: /^[A-Z_]+$/.test(error.message || '') ? error.message : 'REPORT_UNAVAILABLE', observed: null }) + '\n'); process.exitCode = 1; }
}
