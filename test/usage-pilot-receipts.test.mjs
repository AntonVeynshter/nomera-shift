import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { METRIC_KEYS } from '../src/usage-normalize.mjs';
import {
  parsePilotReceiptText, adaptPilotReceipt, summarizePilotWindow,
  PILOT_SDK_FRAME_MEASUREMENT, PILOT_RAW_COUNTER_KEYS, PILOT_RECEIPT_FIELD_TYPES,
} from '../src/usage-pilot-receipts.mjs';

const config = {
  adapter: 'shift-pilot-receipt', projectId: 'fixture-project', scopeId: 'closed-proof', sourceId: 'receipt-source',
  context: { machineId: 'fixture-machine', phase: 'testing' },
};
const RAW_MARKER = 'RAW_PRIVATE_PAYLOAD_MUST_NOT_BE_STORED';
const toolRows = [{"session":"existing-authority","name":"shift_roles_list","neutral":919,"result":1042,"frame":1076},{"session":"existing-authority","name":"shift_roles_list","neutral":722,"result":845,"frame":879},{"session":"existing-authority","name":"shift_roles_show","neutral":619,"result":742,"frame":776},{"session":"existing-authority","name":"shift_roles_show","neutral":364,"result":487,"frame":522},{"session":"existing-authority","name":"shift_roles_show","neutral":603,"result":726,"frame":761},{"session":"existing-authority","name":"shift_roles_next","neutral":552,"result":675,"frame":710},{"session":"existing-authority","name":"shift_roles_next","neutral":503,"result":626,"frame":661},{"session":"existing-authority","name":"shift_source_read","neutral":414,"result":537,"frame":572},{"session":"existing-authority","name":"shift_roles_next","neutral":185,"result":308,"frame":343},{"session":"absent-authority","name":"shift_roles_next","neutral":207,"result":330,"frame":364}];
const cliRows = [{"label":"role-list-0","bytes":669,"exitCode":0},{"label":"role-list-1","bytes":663,"exitCode":0},{"label":"role-list-2","bytes":812,"exitCode":0},{"label":"role-show-critical","bytes":802,"exitCode":0},{"label":"role-show-owned","bytes":812,"exitCode":0},{"label":"role-next-fresh","bytes":681,"exitCode":0},{"label":"role-next-owned","bytes":845,"exitCode":0},{"label":"inherited-source-read","bytes":346,"exitCode":0},{"label":"absent-authority-next","bytes":128,"exitCode":1}];
const lifecycleRows = [{"label":"create","verb":"task create","stdoutUtf8Bytes":642},{"label":"join-origin","verb":"role join","stdoutUtf8Bytes":1060},{"label":"start-once","verb":"task start","stdoutUtf8Bytes":987},{"label":"resume-origin-live","verb":"task resume","stdoutUtf8Bytes":1367},{"label":"coordinator-reassign","verb":"task reassign","stdoutUtf8Bytes":1370},{"label":"join-successor","verb":"role join","stdoutUtf8Bytes":1586},{"label":"resume-successor-live","verb":"task resume","stdoutUtf8Bytes":1370},{"label":"renew-successor","verb":"task renew","stdoutUtf8Bytes":1370},{"label":"replay-renewal","verb":"task renew","stdoutUtf8Bytes":1454},{"label":"former-holder-renew-refused","verb":"task renew","stdoutUtf8Bytes":196},{"label":"resume-successor-terminal","verb":"task resume","stdoutUtf8Bytes":1559},{"label":"verify-successor","verb":"task verify","stdoutUtf8Bytes":509},{"label":"former-holder-finish-refused","verb":"task finish","stdoutUtf8Bytes":191},{"label":"finish-successor","verb":"task finish","stdoutUtf8Bytes":1559}];
const pins = { version: '0.1.0-pilot.6', source: { revision: 'a'.repeat(40), tree: 'b'.repeat(40) } };
const clone = value => structuredClone(value);
const component = (result, name) => result.events.find(event => event.source.receipt.component === name);
const parse = (record, extra = {}) => parsePilotReceiptText(JSON.stringify(record), { ...config, ...extra });
const sourceHash = result => result.events[0].source.receipt.sha256;
const metricTotal = (events, name) => events.reduce((sum, event) =>
  event.metrics[name].value === null ? sum : sum + BigInt(event.metrics[name].value), 0n).toString();

function sdkFixture() {
  return {
    schemaVersion: 1, status: 'passed', cleanClose: true, era: 'modern', ...clone(pins),
    atUtc: '2026-12-06T21:52:07.237Z', inputSha256: 'c'.repeat(64),
    calls: 10, cliCount: 9, connections: 2, cataloguePages: 1,
    toolNames: ['shift_doctor', 'shift_roles_list', 'shift_roles_next', 'shift_roles_show',
      'shift_source_find', 'shift_source_list', 'shift_source_read'],
    measurements: {
      toolResults: clone(toolRows), cliResults: clone(cliRows),
      maximumNeutralResultBytes: 919, maximumActualSdkResultBytes: 1042, maximumCliBytes: 845,
      maximumActualCatalogueBytes: 1020, maximumDecodedIncomingFrameBytes: 1076,
      maximumDecodedOutgoingFrameBytes: 463,
    },
    frameMeasurement: PILOT_SDK_FRAME_MEASUREMENT,
    roleList: { content: RAW_MARKER, sourcePath: 'C:\\private\\' + RAW_MARKER },
    modelTrial: false, taskMutationCalls: 0,
  };
}

function packagedFixture(sdk = sdkFixture()) {
  const text = JSON.stringify(sdk);
  return {
    schemaVersion: 1, status: 'passed', phase: 'packaged', ...clone(pins),
    atUtc: '2026-12-06T21:52:12.578Z', inputSha256: 'd'.repeat(64),
    observation: { session: {
      path: 'C:\\private\\' + RAW_MARKER + '\\SDK_RESULT.json',
      bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex'),
    } },
    fixtureConstruction: { authorities: 1, taskCreates: 3, taskClaims: 1, roleJoins: 0,
      renewals: 0, reassignments: 0, taskStarts: 0 },
    lifecycleOrModelTrial: false,
  };
}

function lifecycleFixture() {
  return {
    schemaVersion: 1, status: 'passed', version: pins.version,
    revision: pins.source.revision, tree: pins.source.tree,
    at: '2026-12-06T21:55:34.415Z', bindingSha256: 'e'.repeat(64),
    taskId: 'native-task', runId: 'native-run', attemptId: 'native-attempt',
    payloadStarts: 1, launchGrants: 1, payloadEntries: 1, payloadExits: 1,
    coordinatorReassignments: 1, continuedSuccessorJoins: 1, renewalCommits: 1,
    ordinaryCompactOutput: {
      capUtf8Bytes: 2048, measurements: clone(lifecycleRows),
      capturedMaximumUtf8Bytes: 1586, calls: 14, unmeasured: 0,
    },
    artifact: { bytes: 21, sha256: 'f'.repeat(64), verificationRef: RAW_MARKER },
    proof: { files: 120, bytes: 432153, sha256: '1'.repeat(64) },
    explicitDetailedOutputs: [],
    actors: { origin: { name: RAW_MARKER, sessionUuid: 'not-an-llm-session' } },
  };
}

function failedInvocation() {
  return {
    marker: 'qualification-initial',
    startedAt: '2026-12-06T21:53:19.243Z', endedAt: '2026-12-06T21:53:19.355Z',
    durationMs: 111, status: 1, signal: null, error: RAW_MARKER,
    stdoutBytes: 0, stderrBytes: 226, result: null,
  };
}

function successfulInvocation() {
  return {
    marker: 'qualification-corrected',
    startedAt: '2026-12-06T21:54:25.750Z', endedAt: '2026-12-06T21:55:34.556Z',
    durationMs: 68804, status: 0, signal: null, error: null,
    stdoutBytes: 383, stderrBytes: 0,
    result: { status: 'passed', phase: 'complete', result: 'C:\\private\\' + RAW_MARKER,
      payloadStarts: 1, runId: 'native-run', proof: { files: 120, bytes: 432153, sha256: '1'.repeat(64) } },
  };
}

function windowOf(...results) {
  return summarizePilotWindow(results.flatMap(result => result.events), {
    requiredReceiptSha256s: [...new Set(results.map(sourceHash))],
  });
}

test('closed SDK receipt separates MCP body, CLI, frame and catalogue measurements', () => {
  const result = parse(sdkFixture());
  assert.equal(result.coverage.complete, true);
  assert.equal(result.events.length, 2);
  const mcp = component(result, 'sdk-mcp'), cli = component(result, 'sdk-cli');
  assert.equal(mcp.metrics.serviceRequests.value, '10');
  assert.equal(mcp.metrics.mcpSdkResultBytes.value, '6318');
  assert.equal(mcp.rawUsage.observedNeutralResultBytes, '5088');
  assert.equal(mcp.rawUsage.observedResultFrameBytes, '6664');
  assert.equal(mcp.rawUsage.cataloguedTools, '7');
  assert.equal(mcp.rawUsage.connections, '2');
  assert.equal(mcp.rawUsage.maximumActualSdkResultBytes, '1042');
  assert.equal(cli.metrics.cliCalls.value, '9');
  assert.equal(cli.metrics.cliOutputBytes.value, '5758');
  assert.equal(cli.rawUsage.maximumCliBytes, '845');
  assert.equal(cli.rawUsage.nonzeroCliExits, '1');
  for (const event of result.events) {
    for (const key of ['inputTokens', 'outputTokens', 'modelCalls', 'toolCalls', 'toolResponseBytes', 'durationMs'])
      assert.equal(event.metrics[key].value, null, key);
    assert.deepEqual(Object.keys(event.metrics).sort(), [...METRIC_KEYS].sort());
    assert.equal(event.model, null);
  }
  assert.notEqual(mcp.overlapKey, cli.overlapKey);
  assert.equal(mcp.source.receipt.byteScope, 'mcp-sdk-call-tool-result-utf8-json');
});

test('wrapper retains 3 creates and 1 claim without repeating its SDK sibling', () => {
  const wrapper = parse(packagedFixture()), sdk = parse(sdkFixture());
  assert.equal(wrapper.coverage.complete, true);
  assert.equal(wrapper.events.length, 1);
  assert.equal(wrapper.events[0].rawUsage.taskCreates, '3');
  assert.equal(wrapper.events[0].rawUsage.taskClaims, '1');
  assert.equal(wrapper.events[0].metrics.cliCalls.value, null);
  assert.equal(wrapper.events[0].metrics.serviceRequests.value, null);
  assert.equal(wrapper.events[0].source.receipt.siblingSdkSha256, sourceHash(sdk));
  const all = [...wrapper.events, ...sdk.events];
  assert.equal(metricTotal(all, 'serviceRequests'), '10');
  assert.equal(metricTotal(all, 'cliCalls'), '9');
  assert.equal(metricTotal(all, 'mcpSdkResultBytes'), '6318');
});

test('lifecycle preserves 14 CLI, 15220 bytes, 1586 maximum and one literal payload start', () => {
  const result = parse(lifecycleFixture());
  assert.equal(result.coverage.complete, true);
  const cli = component(result, 'lifecycle-cli'), workload = component(result, 'workload-starts');
  assert.equal(cli.metrics.cliCalls.value, '14');
  assert.equal(cli.metrics.cliOutputBytes.value, '15220');
  assert.equal(cli.rawUsage.capturedMaximumCliBytes, '1586');
  assert.equal(workload.metrics.workloadStarts.value, '1');
  assert.equal(workload.rawUsage.artifactBytes, '21');
  for (const event of result.events) {
    assert.equal(event.taskId, null);
    assert.equal(event.runId, null);
    assert.equal(event.attemptId, null);
    assert.equal(event.sessionId, null);
    assert.equal(event.agentId, null);
    assert.equal(event.source.receipt.nativeRunId, 'native-run');
    assert.equal(event.source.receipt.nativeAttemptId, 'native-attempt');
    assert.equal(event.metrics.modelCalls.value, null);
  }
});

test('canonical attribution needs explicit context; source task/run remain separate', () => {
  const result = parse(lifecycleFixture(), {
    context: { taskId: 'bound-task', runId: 'bound-run', attemptId: 'bound-attempt',
      sessionId: 'llm-session', agentId: 'bound-agent', machineId: 'host-a', role: 'qa', phase: 'testing' },
  });
  const event = result.events[0];
  assert.equal(event.taskId, 'bound-task');
  assert.equal(event.runId, 'bound-run');
  assert.equal(event.attemptId, 'bound-attempt');
  assert.equal(event.sessionId, 'llm-session');
  assert.equal(event.source.receipt.nativeTaskId, 'native-task');
  assert.equal(event.source.receipt.nativeRunId, 'native-run');
  assert.equal(event.source.receipt.nativeAttemptId, 'native-attempt');
});

test('entries, grants, CLI verbs and successful wrapper never invent another start', () => {
  const record = lifecycleFixture();
  delete record.payloadStarts;
  record.launchGrants = 3; record.payloadEntries = 2;
  const lifecycle = parse(record), success = parse(successfulInvocation());
  const workload = component(lifecycle, 'workload-starts');
  assert.equal(workload.metrics.workloadStarts.value, null);
  assert.equal(workload.rawUsage.launchGrants, '3');
  assert.equal(workload.rawUsage.payloadEntries, '2');
  assert.equal(success.events[0].rawUsage.reportedPayloadStarts, '1');
  assert.equal(success.events[0].metrics.workloadStarts.value, null);
});

test('exact file pins are verified and no role content, path or error leaks', () => {
  for (const record of [sdkFixture(), packagedFixture(), lifecycleFixture(), failedInvocation(), successfulInvocation()]) {
    const text = JSON.stringify(record), bytes = Buffer.byteLength(text);
    const sha256 = createHash('sha256').update(text).digest('hex');
    const result = parsePilotReceiptText(text, { ...config, receiptSha256: sha256, receiptBytes: bytes });
    assert.ok(result.events.length > 0);
    assert.equal(result.events[0].source.receipt.sha256, sha256);
    assert.equal(result.events[0].source.receipt.bytes, String(bytes));
    assert.equal(JSON.stringify(result).includes(RAW_MARKER), false);
    for (const event of result.events) {
      assert.ok(Object.keys(event.rawUsage).every(key => PILOT_RAW_COUNTER_KEYS.includes(key)));
      assert.ok(Object.keys(event.source.receipt).every(key => Object.hasOwn(PILOT_RECEIPT_FIELD_TYPES, key)));
    }
    assert.deepEqual(parsePilotReceiptText(text, { ...config, receiptSha256: '0'.repeat(64) }).coverage.reasons,
      ['PILOT_RECEIPT_HASH_MISMATCH']);
    assert.deepEqual(parsePilotReceiptText(text, { ...config, receiptBytes: bytes + 1 }).coverage.reasons,
      ['PILOT_RECEIPT_SIZE_MISMATCH']);
  }
});

test('copied files have semantic identities independent of sourceId and configured scope', () => {
  const one = parse(sdkFixture());
  const two = parse(sdkFixture(), { sourceId: 'copied-receipt', scopeId: 'other-read-location' });
  assert.deepEqual(one.events.map(event => event.id), two.events.map(event => event.id));
  assert.deepEqual(one.events.map(event => event.overlapKey), two.events.map(event => event.overlapKey));
  const failed = parse(failedInvocation()), success = parse(successfulInvocation());
  const result = windowOf(one, two, failed, success);
  assert.equal(result.valid, true);
  assert.equal(result.deduplicatedRecords, 2);
  assert.equal(result.records, 4);
});

test('per-call tables preserve repeated calls and share only their own aggregate overlap family', () => {
  const record = sdkFixture();
  const aggregate = parse(record);
  const perCall = parse(record, { mode: 'request' });
  assert.equal(perCall.events.length, 19);
  assert.equal(new Set(perCall.events.map(event => event.id)).size, 19);
  assert.equal(metricTotal(perCall.events, 'serviceRequests'), '10');
  assert.equal(metricTotal(perCall.events, 'cliCalls'), '9');
  assert.equal(metricTotal(perCall.events, 'mcpSdkResultBytes'), '6318');
  assert.equal(metricTotal(perCall.events, 'cliOutputBytes'), '5758');
  for (const event of perCall.events) {
    const family = event.source.receipt.component;
    assert.equal(event.overlapKey, component(aggregate, family).overlapKey);
    assert.equal(event.granularity, 'request');
    assert.equal(event.timestamp, null, 'receipt end is not a per-call timestamp');
    assert.equal(event.observedAt, '2026-12-06T21:52:07.237Z');
  }
  assert.ok(perCall.coverage.reasons.includes('PILOT_TIMESTAMP_UNAVAILABLE'));
  const failed = parse(failedInvocation()), success = parse(successfulInvocation());
  const result = windowOf(aggregate, perCall, failed, success);
  assert.equal(result.valid, false);
  assert.ok(result.reasonCodes.includes('PILOT_WINDOW_AGGREGATE_OVERLAP'));
});

test('same receipt identity with changed measured bytes is a conflict', () => {
  const original = parse(sdkFixture()), changedRecord = sdkFixture();
  changedRecord.measurements.cliResults[0].bytes += 1;
  const changed = parse(changedRecord);
  assert.equal(changed.coverage.complete, true);
  assert.equal(component(original, 'sdk-cli').id, component(changed, 'sdk-cli').id);
  const result = windowOf(original, changed, parse(failedInvocation()), parse(successfulInvocation()));
  assert.equal(result.valid, false);
  assert.ok(result.reasonCodes.includes('PILOT_WINDOW_CONFLICT'));
});

test('closed window includes first rejected invocation and keeps wrapper clocks separate', () => {
  const failed = parse(failedInvocation()), success = parse(successfulInvocation()), lifecycle = parse(lifecycleFixture());
  const result = windowOf(failed, success, lifecycle);
  assert.equal(result.valid, true);
  assert.equal(result.invocationWindow.invocations, '2');
  assert.equal(result.invocationWindow.nonzeroExitInvocations, '1');
  assert.equal(result.invocationWindow.sumReportedDurationsMs, '68915');
  assert.equal(result.invocationWindow.wallDurationMs, '135313');
  assert.equal(result.invocationWindow.openedAt, '2026-12-06T21:53:19.243Z');
  assert.equal(result.sourceEffects, 'unknown');
  assert.deepEqual(result.failedReceiptSha256s, [sourceHash(failed)]);
  for (const event of [...failed.events, ...success.events]) {
    assert.equal(event.metrics.durationMs.value, null);
    assert.equal(event.metrics.cliCalls.value, null);
    assert.equal(event.metrics.cliOutputBytes.value, null);
    assert.equal(event.metrics.workloadStarts.value, null);
  }
  assert.equal(failed.events[0].rawUsage.qualifierDurationMs, '111');
  assert.equal(failed.events[0].rawUsage.qualifierStdoutBytes, '0');
  assert.equal(success.events[0].rawUsage.qualifierDurationMs, '68804');
});

test('missing refused call or changing declared receipt set invalidates the window', () => {
  const failed = parse(failedInvocation()), success = parse(successfulInvocation());
  const missing = summarizePilotWindow(success.events, {
    requiredReceiptSha256s: [sourceHash(failed), sourceHash(success)],
  });
  assert.ok(missing.reasonCodes.includes('PILOT_WINDOW_RECEIPT_MISSING'));
  assert.ok(missing.reasonCodes.includes('PILOT_WINDOW_FAILED_INVOCATION_MISSING'));
  const successOnly = windowOf(success);
  assert.equal(successOnly.valid, false);
  assert.ok(successOnly.reasonCodes.includes('PILOT_WINDOW_FAILED_INVOCATION_MISSING'));
  assert.equal(summarizePilotWindow([...failed.events, ...success.events]).valid, false);
  const duplicate = summarizePilotWindow([...failed.events, ...success.events], {
    requiredReceiptSha256s: [sourceHash(failed), sourceHash(success), sourceHash(failed)],
  });
  assert.ok(duplicate.reasonCodes.includes('PILOT_WINDOW_DUPLICATE_RECEIPT_DECLARATION'));
});

test('wrapper window requires the exact sibling SHA and byte length', () => {
  const failed = parse(failedInvocation()), success = parse(successfulInvocation());
  const wrapper = parse(packagedFixture()), sdk = parse(sdkFixture());
  assert.equal(windowOf(wrapper, sdk, failed, success).valid, true);
  assert.ok(windowOf(wrapper, failed, success).reasonCodes.includes('PILOT_WINDOW_SDK_SIBLING_MISSING'));
  const mismatch = packagedFixture();
  mismatch.observation.session.bytes += 1;
  assert.ok(windowOf(parse(mismatch), sdk, failed, success).reasonCodes.includes('PILOT_WINDOW_SDK_SIBLING_MISSING'));
});

test('overlapping qualifier intervals do not yield an additive duration', () => {
  const failed = parse(failedInvocation()), record = successfulInvocation();
  record.startedAt = '2026-12-06T21:53:19.300Z';
  const result = windowOf(failed, parse(record));
  assert.equal(result.valid, false);
  assert.ok(result.reasonCodes.includes('PILOT_WINDOW_INVOCATION_INTERVAL_OVERLAP'));
  assert.equal(result.invocationWindow.sumReportedDurationsMs, null);
});

test('explicit refusal detail needs a parent binding, drops raw error, does not assert global effects', () => {
  const record = { status: 'refused-before-side-effects', phase: 'binding-unchecked',
    error: RAW_MARKER, fixtureCreated: false, noAutomaticRetry: true };
  const failed = parse(failedInvocation()), success = parse(successfulInvocation());
  assert.ok(parse(record).coverage.reasons.includes('PILOT_REFUSAL_BINDING_REQUIRED'));
  const detail = parse(record, { parentReceiptSha256: sourceHash(failed) });
  assert.equal(detail.events[0].source.receipt.fixtureCreated, false);
  assert.equal(detail.events[0].timestamp, null);
  assert.equal(detail.coverage.complete, false);
  assert.equal(JSON.stringify(detail).includes(RAW_MARKER), false);
  const result = windowOf(failed, success, detail);
  assert.equal(result.valid, true);
  assert.equal(result.sourceEffects, 'unknown');
  const incorrect = parse(record, { parentReceiptSha256: sourceHash(success) });
  assert.ok(windowOf(failed, success, incorrect).reasonCodes.includes('PILOT_WINDOW_REFUSAL_BINDING_MISMATCH'));
});

test('decimal-string arithmetic remains exact above Number.MAX_SAFE_INTEGER', () => {
  const record = sdkFixture();
  const body = '90071992547409930', frame = '90071992547410000';
  record.calls = 1; record.cliCount = 1;
  record.measurements.toolResults = [{ session: 'observer', name: 'shift_roles_list', neutral: body, result: body, frame }];
  record.measurements.cliResults = [{ label: 'large-result', bytes: body, exitCode: 0 }];
  Object.assign(record.measurements, { maximumNeutralResultBytes: body, maximumActualSdkResultBytes: body,
    maximumCliBytes: body, maximumDecodedIncomingFrameBytes: frame });
  const result = parse(record);
  assert.equal(result.coverage.complete, true);
  assert.equal(component(result, 'sdk-mcp').metrics.mcpSdkResultBytes.value, body);
  assert.equal(component(result, 'sdk-cli').metrics.cliOutputBytes.value, body);
});

test('unsafe, missing, fractional, negative and inconsistent counters fail atomically', () => {
  const mutations = [
    r => { r.calls = 9; },
    r => { r.cliCount = 8; },
    r => { r.measurements.toolResults[0].result = 2 ** 53; },
    r => { r.measurements.toolResults[0].result = '01'; },
    r => { r.measurements.toolResults[0].result = -1; },
    r => { r.measurements.toolResults[0].result = 1.5; },
    r => { delete r.measurements.cliResults[0].bytes; },
    r => { r.measurements.maximumActualSdkResultBytes = 1041; },
    r => { r.measurements.maximumDecodedIncomingFrameBytes = 1000; },
    r => { r.measurements.maximumActualCatalogueBytes = 1077; },
    r => { r.measurements.toolResults[0].neutral = 1043; },
    r => { r.measurements.cliResults[0].exitCode = 0.1; },
    r => { r.toolNames.push(r.toolNames[0]); },
  ];
  for (const mutate of mutations) {
    const record = sdkFixture(); mutate(record);
    const result = parse(record);
    assert.equal(result.coverage.complete, false);
    assert.equal(result.events.length, 0);
    assert.equal(result.coverage.acceptedRecords, 0);
  }
  assert.equal(parse(sdkFixture(), { maxRecords: 1 }).events.length, 0);
});

test('lifecycle missing measurements, unmeasured calls and aliases do not claim complete totals', () => {
  for (const mutate of [
    r => { r.ordinaryCompactOutput.unmeasured = 1; },
    r => { r.ordinaryCompactOutput.measurements.pop(); },
    r => { r.ordinaryCompactOutput.capturedMaximumUtf8Bytes = 1585; },
    r => { r.ordinaryCompactOutput.measurements[0].stdoutUtf8Bytes = 2049; },
    r => { r.explicitDetailedOutputs = [{ label: RAW_MARKER }]; },
    r => { r.payloadStarts = -1; },
  ]) {
    const record = lifecycleFixture(); mutate(record);
    const result = parse(record);
    assert.equal(result.events.length, 0);
    assert.equal(result.coverage.complete, false);
  }
});

test('schema, timezone, clock rollover and incomplete process close are refused', () => {
  for (const mutate of [
    r => { r.frameMeasurement = 'bytes are tokens'; },
    r => { r.cleanClose = false; },
    r => { r.schemaVersion = 2; },
    r => { r.atUtc = '2026-02-30T00:00:00Z'; },
    r => { r.atUtc = '2026-12-06T00:00:00'; },
    r => { r.atUtc = '2026-12-06T00:00:00.1234Z'; },
  ]) {
    const record = sdkFixture(); mutate(record);
    assert.equal(parse(record).events.length, 0);
  }
  const reverse = failedInvocation(); reverse.endedAt = '2026-12-06T20:00:00Z';
  assert.equal(parse(reverse).events.length, 0);
  const signaled = failedInvocation(); signaled.signal = 'SIGTERM';
  assert.equal(parse(signaled).events.length, 0);
  assert.equal(parse(sdkFixture(), { format: 'jsonl' }).events.length, 0);
  assert.equal(parse(sdkFixture(), { kind: 'lifecycle' }).events.length, 0);
});

test('bounded input, malformed JSON and direct parsed input require explicit provenance', () => {
  assert.equal(parsePilotReceiptText('{', config).events.length, 0);
  assert.equal(parsePilotReceiptText('x'.repeat(1024 * 1024 + 1), config).events.length, 0);
  const rows = sdkFixture();
  rows.measurements.toolResults = Array.from({ length: 1025 }, () => clone(toolRows[0]));
  assert.equal(parse(rows).events.length, 0);
  assert.equal(adaptPilotReceipt(sdkFixture(), config).events.length, 0);
  const text = JSON.stringify(sdkFixture());
  const result = adaptPilotReceipt(JSON.parse(text), {
    ...config, receiptSha256: createHash('sha256').update(text).digest('hex'), receiptBytes: Buffer.byteLength(text),
  });
  assert.equal(result.coverage.complete, true);
  assert.equal(parse(sdkFixture(), { scopeId: '../../raw payload' }).events.length, 0);
});

test('all-source known zeros remain measured only when explicitly declared in a closed receipt', () => {
  const record = sdkFixture();
  record.calls = 0; record.cliCount = 0;
  record.measurements.toolResults = []; record.measurements.cliResults = [];
  Object.assign(record.measurements, { maximumNeutralResultBytes: 0, maximumActualSdkResultBytes: 0,
    maximumCliBytes: 0, maximumDecodedIncomingFrameBytes: 1076 });
  const result = parse(record);
  assert.equal(result.coverage.complete, true);
  assert.equal(component(result, 'sdk-mcp').metrics.serviceRequests.value, '0');
  assert.equal(component(result, 'sdk-mcp').metrics.serviceRequests.quality, 'measured');
  assert.equal(component(result, 'sdk-cli').metrics.cliCalls.value, '0');
  assert.equal(component(result, 'sdk-mcp').metrics.modelCalls.value, null);
  assert.equal(component(result, 'sdk-mcp').metrics.inputTokens.value, null);
});

test('larger caller limits clamp to the local safety cap and invalid config stays bounded', () => {
  assert.equal(parse(sdkFixture(), { maxRecords: 100000 }).coverage.complete, true);
  assert.equal(parsePilotReceiptText(JSON.stringify(sdkFixture()), null).events.length, 0);
  const text = JSON.stringify(sdkFixture());
  assert.equal(adaptPilotReceipt(sdkFixture(), { ...config,
    receiptSha256: createHash('sha256').update(text).digest('hex'), receiptBytes: 0 }).events.length, 0);
});

test('window rejects malformed normalized metrics and unbounded receipt metadata', () => {
  const failed = parse(failedInvocation()), success = parse(successfulInvocation());
  const invalid = clone(failed);
  invalid.events[0].rawUsage.qualifierDurationMs = '01';
  assert.ok(windowOf(invalid, success).reasonCodes.includes('PILOT_WINDOW_EVENT_INVALID'));
  const injected = clone(failed);
  injected.events[0].source.receipt.error = RAW_MARKER;
  assert.ok(windowOf(injected, success).reasonCodes.includes('PILOT_WINDOW_EVENT_INVALID'));
  const mutated = clone(failed);
  mutated.events[0].metrics.cliCalls = { value: 1.5, quality: 'measured' };
  assert.ok(windowOf(mutated, success).reasonCodes.includes('PILOT_WINDOW_EVENT_INVALID'));
});

test('native Unicode role attribution is preserved and invalid supplied roles are diagnosed', () => {
  for (const role of ['Lighting artist', 'Writer / QA', '😀'.repeat(100), 'QA\ncoordination']) {
    const result = parse(lifecycleFixture(), { context: { role } });
    assert.equal(result.coverage.complete, true);
    assert.ok(result.events.every(event => event.role === role));
  }
  for (const role of [' qa', 'qa ', '', '😀'.repeat(101), 7]) {
    const result = parse(lifecycleFixture(), { context: { role } });
    assert.equal(result.coverage.complete, false);
    assert.ok(result.coverage.reasons.includes('ROLE_INVALID'));
    assert.ok(result.events.every(event => event.role === null));
  }
  assert.equal(parse(lifecycleFixture(), { context: { role: null } }).coverage.complete, true);
  assert.equal(parse(lifecycleFixture()).coverage.complete, true);
});
