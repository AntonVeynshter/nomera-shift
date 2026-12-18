import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { summarize } from './summarize-audit.mjs';

const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const script = fileURLToPath(new URL('./summarize-audit.mjs', import.meta.url));
const when = second => `2026-12-05T00:00:${String(second).padStart(2, '0')}.000Z`;
function fixture() {
  const root = fs.mkdtempSync(path.join(process.env.MEASUREMENT_TEST_TMPDIR || os.tmpdir(), 'audit-summary-test-'));
  const audit = path.join(root, 'observer'); fs.mkdirSync(audit);
  const session = 'session-fixture', stdout = Buffer.from('ok\n'), stderr = Buffer.alloc(0);
  const common = { code: 0, signal: null, timed_out: false, execution_error: null, captured_bytes: 3, capture_truncated: false, stdout_sha256: sha(stdout), stderr_sha256: sha(stderr) };
  const raw = { ...common, call: 1, backend_dispatch: 1, observed: { stdout: 3, stderr: 0 }, encoding: 'base64', stdout: stdout.toString('base64'), stderr: '', drain_incomplete: false, request: { executable: 'PRIVATE_EXE', args: ['PRIVATE_ARG'], cwd: null } };
  const rows = [
    { event: 'session.start', session, utc: when(0) },
    { event: 'protocol.call', control_call: 1, method: 'initialize', utc: when(0) },
    { event: 'protocol.call', control_call: 2, method: 'ping', utc: when(0) },
    { event: 'protocol.call', control_call: 3, method: 'tools/list', utc: when(0) },
    { event: 'tool.call', call: 1, name: 'execute', utc: when(1) },
    { event: 'backend.dispatch', call: 1, backend_dispatch: 1, utc: when(2) },
    { event: 'backend.result', call: 1, backend_dispatch: 1, observed_stdout_bytes: 3, observed_stderr_bytes: 0, ...common, utc: when(4) },
    { event: 'tool.result', call: 1, delivered_serialized_bytes: 501, delivered_text_bytes: 401, delivered_sha256: sha('recorded-client-result-one'), utc: when(5) },
    { event: 'tool.call', call: 2, name: 'page', utc: when(6) },
    { event: 'tool.result', call: 2, delivered_serialized_bytes: 1001, delivered_text_bytes: 901, delivered_sha256: sha('recorded-client-result-two'), utc: when(7) },
    { event: 'session.close', model_tool_calls: 2, backend_dispatches: 1, service_requests: 3, service_request_counts: { initialize: 1, ping: 1, 'tools/list': 1 }, utc: when(8) }
  ].map((row, i) => ({ ...row, monotonic_ns: String(i + 1000) }));
  const log = path.join(audit, `${session}.jsonl`), rawPath = path.join(audit, `${session}-1.raw.json`);
  const write = () => { fs.writeFileSync(log, rows.map(r => JSON.stringify(r)).join('\n') + '\n'); fs.writeFileSync(rawPath, JSON.stringify(raw)); };
  write();
  return { root, audit, session, rows, raw, log, rawPath, write, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('complete audit totals equal independently specified recorded values and keep unavailable metrics separate', () => {
  const f = fixture();
  try {
    const r = summarize(f.audit);
    assert.equal(r.status, 'complete'); assert.equal(r.complete, true); assert.deepEqual(r.issues, []);
    assert.equal(r.observed.tool_requests, 2); assert.equal(r.observed.backend_dispatches, 1); assert.equal(r.observed.service_requests, 3);
    assert.equal(r.observed.delivered_serialized_bytes, 1502); assert.equal(r.observed.delivered_text_bytes, 1302);
    assert.equal(r.observed.max_serialized_bytes, 1001); assert.equal(r.observed.max_text_bytes, 901); assert.equal(r.observed.limit_violations, 0);
    assert.equal(r.first_correct_action.status, 'unavailable'); assert.equal(r.cli_usage.status, 'unavailable'); assert.equal(r.actual_workload_starts.status, 'unavailable');
  } finally { f.cleanup(); }
});

test('absent/empty source never means zero expense; missing close, damaged record and missing results are incomplete', () => {
  const f = fixture();
  try {
    const absent = summarize(path.join(f.root, 'absent')); assert.equal(absent.status, 'unavailable'); assert.equal(absent.observed, null);
    const empty = path.join(f.root, 'empty'); fs.mkdirSync(empty); assert.equal(summarize(empty).observed, null);
    f.rows.pop(); f.write(); const cut = summarize(f.audit); assert.equal(cut.status, 'incomplete'); assert.ok(cut.issues.some(x => x.code === 'CLOSE_MISSING_OR_INCONSISTENT'));
    fs.appendFileSync(f.log, '{"event":'); const damaged = summarize(f.audit); assert.equal(damaged.complete, false); assert.ok(damaged.issues.some(x => x.code === 'DAMAGED_RECORD'));
    const withoutResults = f.rows.filter(x => x.event !== 'tool.result'); fs.writeFileSync(f.log, withoutResults.map(JSON.stringify).join('\n') + '\n');
    const noResults = summarize(f.audit); assert.equal(noResults.observed.delivered_serialized_bytes, null); assert.equal(noResults.observed.limit_violations, null);
    f.rows.filter(x => x.event === 'tool.result').forEach(x => x.delivered_serialized_bytes = 'unknown'); f.write();
    assert.equal(summarize(f.audit).observed.delivered_serialized_bytes, null);
  } finally { f.cleanup(); }
});

test('annotation supplies first action only for a valid reference and consistent time', () => {
  const f = fixture();
  try {
    const annotation = { session: f.session, call: 1, evidenceRef: 'review://trial/first-action' };
    const r = summarize(f.audit, { annotation, successorStart: when(1) });
    assert.equal(r.first_correct_action.status, 'available'); assert.equal(r.first_correct_action.dispatch_source, 'backend.dispatch');
    assert.equal(r.first_correct_action.dispatched_at, when(2)); assert.equal(r.first_correct_action.confirmed_at, when(5));
    assert.equal(r.first_correct_action.dispatch_latency_ms, 1000); assert.equal(r.first_correct_action.confirmation_latency_ms, 4000);
    assert.equal(summarize(f.audit, { annotation }).first_correct_action.dispatch_latency_ms, null);
    for (const invalid of [{ ...annotation, session: 'missing' }, { ...annotation, call: 99 }, { ...annotation, evidenceRef: '' }]) assert.equal(summarize(f.audit, { annotation: invalid }).first_correct_action.status, 'unavailable');
    assert.equal(summarize(f.audit, { annotation, successorStart: 'invalid' }).first_correct_action.status, 'unavailable');
    assert.equal(summarize(f.audit, { annotation, successorStart: when(6) }).first_correct_action.status, 'unavailable');
  } finally { f.cleanup(); }
});

test('missing raw, truncated capture and byte limit violations remain explicit', () => {
  const f = fixture();
  try {
    fs.unlinkSync(f.rawPath); const missing = summarize(f.audit); assert.equal(missing.complete, false); assert.equal(missing.observed.missing_raw_records, 1);
    f.raw.capture_truncated = true; f.raw.observed.stdout = 30;
    const br = f.rows.find(x => x.event === 'backend.result'); br.capture_truncated = true; br.observed_stdout_bytes = 30;
    const result = f.rows.find(x => x.event === 'tool.result'); result.delivered_serialized_bytes = 3000; f.write();
    const r = summarize(f.audit); assert.equal(r.complete, false); assert.equal(r.observed.capture_truncated, 1); assert.equal(r.observed.limit_violations, 1);
  } finally { f.cleanup(); }
});

test('CLI emits bounded summary, keeps private arguments out, and never modifies audit source', () => {
  const f = fixture();
  try {
    const out = path.join(f.root, 'report.json'), before = sha(fs.readFileSync(f.log));
    const run = spawnSync(process.execPath, [script, '--audit-dir', f.audit, '--out', out], { encoding: 'utf8' });
    assert.equal(run.status, 0); assert.ok(Buffer.byteLength(run.stdout) <= 2048); assert.equal(run.stderr, '');
    assert.equal(JSON.parse(run.stdout).observed.delivered_serialized_bytes, 1502); assert.ok(!run.stdout.includes('PRIVATE_ARG')); assert.ok(!run.stdout.includes('PRIVATE_EXE'));
    assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).complete, true); assert.equal(sha(fs.readFileSync(f.log)), before);
    const refused = spawnSync(process.execPath, [script, '--audit-dir', f.audit, '--out', f.log], { encoding: 'utf8' });
    assert.equal(refused.status, 1); assert.equal(JSON.parse(refused.stdout).error, 'OUTPUT_INSIDE_AUDIT_REFUSED'); assert.equal(sha(fs.readFileSync(f.log)), before);
  } finally { f.cleanup(); }
});
