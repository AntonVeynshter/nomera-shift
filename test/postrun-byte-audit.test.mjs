import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { analyze, comparisonProjection, GATEWAY_FORMAT_SHA256 } from './support/postrun-byte-audit.mjs';

const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const dir = path.dirname(fileURLToPath(import.meta.url));
const adapter = path.join(dir, 'support', 'postrun-byte-audit.mjs');
const gatewaySource = process.env.NOMERA_SHIFT_BYTE_AUDIT_GATEWAY_SOURCE ?? path.join(dir, 'support', 'measurement', 'gateway.mjs');
const testRoot = process.env.NOMERA_SHIFT_BYTE_AUDIT_TEST_ROOT ?? os.tmpdir();

function fixture() {
  const root = fs.mkdtempSync(path.join(testRoot, 'postrun-byte-audit-'));
  for (const name of ['audit', 'native', 'support', 'out']) fs.mkdirSync(path.join(root, name));
  const ref = (name, value, json = true) => {
    const full = path.join(root, name);
    const data = Buffer.isBuffer(value) ? value : Buffer.from(json ? JSON.stringify(value) + '\n' : value);
    fs.writeFileSync(full, data);
    return { path: full, bytes: data.length, sha256: hash(data) };
  };
  const frozenSource = fs.readFileSync(gatewaySource);
  assert.equal(hash(frozenSource), GATEWAY_FORMAT_SHA256);
  const session = 'synthetic_session';
  const firstId = 'toolu_' + 'x'.repeat(280), secondId = 'toolu_second';
  const firstText = 'α'.repeat(950) + ' "ok"\\tail';
  const exact = 'exit=0 signal=- timeout=false error=- captured=7 observed=7 truncated=false drain_incomplete=false\npage=1\n[stdout]\n ready\n\n[stderr]\n';
  const secondText = exact.trimEnd();
  const payloads = [firstText, exact].map(text => ({ content: [{ type: 'text', text }], isError: false }));
  const args = [{ executable: 'fixture-only', args: ['one'] }, { executable: 'fixture-only', args: ['two'] }];
  let seq = 0;
  const stamp = row => ({ utc: '2026-01-01T00:00:00.000Z', monotonic_ns: String(++seq), ...row });
  const audit = [stamp({ event: 'session.start', session })];
  for (let i = 0; i < 2; i++) {
    audit.push(stamp({ event: 'tool.call', call: i + 1, name: 'execute', arguments_sha256: hash(JSON.stringify(args[i])) }));
    audit.push(stamp({ event: 'backend.dispatch', call: i + 1, backend_dispatch: i + 1 }));
    audit.push(stamp({ event: 'tool.result', call: i + 1, page: 1, more: false, delivered_text_bytes: Buffer.byteLength(payloads[i].content[0].text), delivered_serialized_bytes: Buffer.byteLength(JSON.stringify(payloads[i])), delivered_sha256: hash(JSON.stringify(payloads[i])) }));
  }
  audit.push(stamp({ event: 'session.close', model_tool_calls: 2, backend_dispatches: 2 }));
  const native = [];
  for (let i = 0; i < 2; i++) {
    native.push({ receivedAt: '2026-01-01T00:00:00.000Z', elapsedMs: i * 2, event: { type: 'assistant', message: { content: [{ type: 'tool_use', id: [firstId, secondId][i], name: 'mcp__fixture__execute', input: args[i] }] } } });
    native.push({ receivedAt: '2026-01-01T00:00:00.001Z', elapsedMs: i * 2 + 1, event: { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: [firstId, secondId][i], content: [firstText, secondText][i] }] } } });
  }
  native.push({ receivedAt: '2026-01-01T00:00:01.000Z', elapsedMs: 1000, event: { type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 1, output_tokens: 1 } } });
  const manifest = {
    schema: 1, label: 'synthetic-analysis-only', sessionId: session,
    toolNames: { execute: 'mcp__fixture__execute', page: 'mcp__fixture__page' },
    inputs: {
      gatewaySource: ref('support/gateway.mjs', frozenSource, false),
      gatewayAudit: ref('audit/' + session + '.jsonl', audit.map(x => JSON.stringify(x)).join('\n') + '\n', false),
      nativeEvents: ref('native/events.jsonl', native.map(x => JSON.stringify(x)).join('\n') + '\n', false),
      closureReceipt: ref('support/closed.json', { closed: true })
    },
    rawResults: [{
      call: 2, ...ref('audit/' + session + '-2.raw.json', {
        call: 2, backend_dispatch: 2, encoding: 'base64', stdout: Buffer.from(' ready\n').toString('base64'), stderr: '',
        stdout_sha256: hash(' ready\n'), stderr_sha256: hash(''), captured_bytes: 7, observed: { stdout: 7, stderr: 0 },
        code: 0, signal: null, timed_out: false, execution_error: null, capture_truncated: false, drain_incomplete: false
      })
    }],
    closure: { input: 'closureReceipt', checks: [{ pointer: '/closed', equals: true }] }
  };
  const rdcRaw = { content: [{ type: 'text', text: 'one' }, { type: 'text', text: 'two-ø' }], isError: false };
  manifest.inputs.initiatorJournal = ref('support/initiator.json', { summary: { records: 1 }, records: [{ seq: 1, tool: 'fixture-record', utc: '2026-01-01T00:00:00.000Z', raw_result: rdcRaw, utf8_text_bytes: 10, serialized_result_bytes: Buffer.byteLength(JSON.stringify(rdcRaw)), text_cap_exceeded: false, serialized_cap_exceeded: false }] });
  manifest.inputs.initiatorFinal = ref('support/initiator-final.json', { reportedFinalJournalPublicationUtc: '2026-01-01T00:00:01.000Z', finalPublicationRaw: 'published', reportedPublicationTextBytes: 9, reportedPublicationSerializedBytes: 11 });
  return { root, ref, manifest, native, payloads };
}
function withFixture(fn) {
  const f = fixture();
  try { fn(f); fs.rmSync(f.root, { recursive: true }); }
  catch (error) { console.error('Preserved failed synthetic fixture: ' + f.root); throw error; }
}

test('direct and trimmed native payloads recover exact gateway hashes; wrapper bytes remain separate', () => withFixture(f => {
  const report = analyze(f.manifest);
  assert.equal(report.status, 'complete');
  assert.equal(report.inputsUnchanged, true);
  assert.equal(report.successor.count, 2);
  assert.equal(report.gatewayBoundary.compliant, true);
  assert.deepEqual(report.successor.native.serializedOver2048Calls, [1]);
  assert.equal(report.successor.pairs[0].gatewayHashRecoveredFromNative, true);
  assert.equal(report.successor.pairs[1].rawReconstruction.hashMatchesAudit, true);
  assert.equal(report.successor.pairs[1].transformation.trimEndEqual, true);
  assert.equal(report.successor.pairs[1].textDifferenceNativeMinusGateway, -1);
  assert.equal(report.successor.gateway.textUtf8Bytes, f.payloads.reduce((n, p) => n + Buffer.byteLength(p.content[0].text), 0));
  assert.equal(report.initiator.beforePublication.textUtf8Bytes, 10);
  assert.equal(report.initiator.allRdcCallsIncludingPublication.textUtf8Bytes, 19);
  assert.deepEqual(report.initiator.allRdcCallsIncludingPublication.mismatchingRecordedRows, []);
  const expected = comparisonProjection(report);
  const oracle = structuredClone(report);
  oracle.createdUtc = 'different generated timestamp';
  oracle.successor.pairs[1].rawReconstruction.rawPath = 'different copied input location';
  oracle.successor.nativeGatewayTextDifferences[0].rawReconstruction.rawPath = 'different copied input location';
  assert.deepEqual(comparisonProjection(oracle), expected);
  f.manifest.inputs.referenceReport = f.ref('support/reference.json', oracle);
  const compared = analyze(f.manifest);
  assert.equal(compared.calibration.matched, true);
  assert.deepEqual(compared.calibration.differingPointers, []);
}));

test('missing native reply or raw recovery evidence stays incomplete with unknown totals', () => {
  withFixture(f => {
    f.manifest.inputs.nativeEvents = f.ref('native/events.jsonl', f.native.filter((_, i) => i !== 3).map(x => JSON.stringify(x)).join('\n') + '\n', false);
    const report = analyze(f.manifest);
    assert.equal(report.status, 'incomplete');
    assert.equal(report.counts.nativeToolResults, 1);
    assert.equal(report.successor.native.textUtf8Bytes, null);
    assert.equal(report.gatewayBoundary.compliant, null);
    assert(report.issues.some(x => x.code === 'COUNT_MISMATCH'));
  });
  withFixture(f => {
    f.manifest.rawResults = [];
    const report = analyze(f.manifest);
    assert.equal(report.status, 'incomplete');
    assert.deepEqual(report.successor.unresolvedGatewayHashes, [2]);
    assert.equal(report.successor.gateway.serializedCallToolResultUtf8Bytes, null);
    assert.equal(report.gatewayBoundary.compliant, null);
  });
});

test('wrong native tool and arbitrary client transformation cannot establish correlation', () => {
  withFixture(f => {
    f.native[0].event.message.content[0].name = 'mcp__other__execute';
    f.manifest.inputs.nativeEvents = f.ref('native/events.jsonl', f.native.map(x => JSON.stringify(x)).join('\n') + '\n', false);
    const report = analyze(f.manifest);
    assert.equal(report.status, 'incomplete');
    assert(report.issues.some(x => x.code === 'NATIVE_TOOL_NAME_MISMATCH'));
    assert.equal(report.successor.gateway.textUtf8Bytes, null);
    assert.equal(report.gatewayBoundary.compliant, null);
  });
  withFixture(f => {
    f.native[3].event.message.content[0].content = 'unrelated replacement content';
    f.manifest.inputs.nativeEvents = f.ref('native/events.jsonl', f.native.map(x => JSON.stringify(x)).join('\n') + '\n', false);
    const report = analyze(f.manifest);
    assert.equal(report.status, 'incomplete');
    assert(report.issues.some(x => x.code === 'CLIENT_TRANSFORMATION_UNSUPPORTED'));
    assert.equal(report.successor.pairs[1].rawReconstruction.hashMatchesAudit, true);
    assert.equal(report.successor.native.textUtf8Bytes, null);
    assert.equal(report.gatewayBoundary.compliant, null);
  });
});

test('formatter pin and explicit closure evidence are required', () => {
  withFixture(f => {
    f.manifest.inputs.gatewaySource.sha256 = '0'.repeat(64);
    const report = analyze(f.manifest);
    assert.equal(report.status, 'unavailable');
    assert.equal(report.successor, null);
    assert(report.issues.some(x => x.code === 'UNSUPPORTED_GATEWAY_FORMAT'));
  });
  withFixture(f => {
    delete f.manifest.closure;
    const report = analyze(f.manifest);
    assert.equal(report.status, 'incomplete');
    assert.equal(report.captureClosure.status, 'unavailable');
    assert(report.issues.some(x => x.code === 'CAPTURE_CLOSURE_UNAVAILABLE'));
    assert.equal(report.successor.gateway.textUtf8Bytes, null);
    assert.equal(report.gatewayBoundary.compliant, null);
    assert.equal(report.observedPartial.correlatedRowCount, 2);
    assert(report.observedPartial.gateway.textUtf8Bytes > 0);
    assert.equal(report.initiator, null);
    assert.equal(report.observedPartial.initiator.rows.length, 1);
  });
  withFixture(f => {
    f.manifest.inputs.nativeEvents = f.ref('native/events.jsonl', f.native.slice(0, -1).map(x => JSON.stringify(x)).join('\n') + '\n', false);
    const report = analyze(f.manifest);
    assert.equal(report.status, 'incomplete');
    assert(report.issues.some(x => x.code === 'NATIVE_FINAL_RESULT_MISSING'));
    assert.equal(report.successor.native.maxSerializedToolResultUtf8Bytes, null);
    assert.equal(report.gatewayBoundary.compliant, null);
    assert.equal(report.successor.pairs.length, 2);
  });
  withFixture(f => {
    const originalRead = fs.readFileSync;
    let changed = false;
    fs.readFileSync = function (name, ...args) {
      const data = originalRead.call(fs, name, ...args);
      if (name === f.manifest.inputs.closureReceipt.path && !changed) {
        changed = true;
        fs.writeFileSync(name, '{"closed":true,"changedAfterFirstRead":true}\n');
      }
      return data;
    };
    let report;
    try { report = analyze(f.manifest); } finally { fs.readFileSync = originalRead; }
    assert.equal(report.inputsUnchanged, false);
    assert.equal(report.status, 'incomplete');
    assert(report.issues.some(x => x.code === 'SOURCE_CHANGED'));
    assert.equal(report.successor.gateway.maxSerializedCallToolResultUtf8Bytes, null);
    assert.equal(report.gatewayBoundary.compliant, null);
    assert.equal(report.observedPartial.correlatedRowCount, 2);
  });
});

test('CLI writes one new external report, respects its byte cap, and refuses source/overwrite targets', () => withFixture(f => {
  const manifestRef = f.ref('manifest.json', f.manifest);
  const run = out => spawnSync(process.execPath, [adapter, '--manifest', manifestRef.path, '--out', out], { encoding: 'utf8', timeout: 10000 });
  const invalidManifest = spawnSync(process.execPath, [adapter, '--manifest', path.join(f.root, 'native'), '--out', path.join(f.root, 'out', 'unused.json')], { encoding: 'utf8', timeout: 10000 });
  assert.equal(invalidManifest.status, 1);
  assert.equal(JSON.parse(invalidManifest.stdout).error, 'MANIFEST_FILE_REFUSED');
  const inside = path.join(f.root, 'audit', 'forbidden.json');
  const refused = run(inside);
  assert.equal(refused.status, 1);
  assert.equal(JSON.parse(refused.stdout).error, 'OUTPUT_INSIDE_CAPTURE_REFUSED');
  assert.equal(fs.existsSync(inside), false);
  const output = path.join(f.root, 'out', 'report.json');
  const success = run(output);
  assert.equal(success.status, 0, success.stderr + success.stdout);
  assert(Buffer.byteLength(success.stdout) <= 2048);
  assert.equal(JSON.parse(success.stdout).complete, true);
  const original = fs.readFileSync(output);
  const repeat = run(output);
  assert.equal(repeat.status, 1);
  assert.equal(JSON.parse(repeat.stdout).error, 'OUTPUT_EXISTS');
  assert(fs.readFileSync(output).equals(original));
  for (const ref of [...Object.values(f.manifest.inputs), ...f.manifest.rawResults]) assert.equal(hash(fs.readFileSync(ref.path)), ref.sha256);
}));
