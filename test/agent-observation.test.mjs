import test from 'node:test';
import assert from 'node:assert/strict';
import { OBSERVATION_RUN_SCHEMA, assembleAgentObservation } from '../src/agent-observation.mjs';
import { buildAgentCensus } from '../src/agent-census.mjs';
import { usageDigest } from '../src/usage-service.mjs';

const SCHEMA = 'shift.agent-observation-run.v1';
const PROJECT = 'synthetic-observation';
const MACHINE = 'north-window', OFFLINE = 'offline-lab';
const AS_OF = '2026-07-15T11:00:00.000Z', FROM = '2026-07-15T10:00:00.000Z';
const ROLE_TIME = '2026-07-15T10:58:00.000Z', ROLE_REF = 'proof:authority-snapshot';
const ACTOR = 'a1b2c3d4-e5f6-4789-8abc-000000000001';
const OTHER = 'a1b2c3d4-e5f6-4789-8abc-000000000002';
const HOLDER = 'a1b2c3d4-e5f6-4789-8abc-000000000009';
const PROGRAM = '/opt/synthetic-tools/reader';
const tick = (iso, milliseconds) => new Date(Date.parse(iso) + milliseconds).toISOString();
const encode = value => JSON.stringify(value);
const assemble = value => assembleAgentObservation(encode(value));

function row(eventIndex, timestamp, verb = 'read', actorId = ACTOR) {
  return { eventIndex, event: {
    timestamp, toolName: 'start_process',
    arguments: { command: PROGRAM + ' ' + verb +
      (actorId === null ? '' : ' --agent-id ' + actorId), timeout_ms: 3000 },
  } };
}
function fixture() {
  const records = [
    row(11, '07/15/2026, 12:45:00'),
    row(12, '2026-07-15T10:46:00Z', 'heartbeat', OTHER),
    row(13, '2026-07-15T10:47:00Z', 'status'),
    row(14, '2026-07-15T10:48:00Z', 'read', null),
  ];
  return {
    schema: SCHEMA, runId: 'synthetic-observation-01', projectId: PROJECT,
    asOf: AS_OF, timezone: 'Europe/Berlin', machines: [MACHINE, OFFLINE],
    cutoffEvidenceRef: 'proof:fixed-cutoff',
    desktopCommander: [{
      machineId: MACHINE, status: 'available', records,
      policy: {
        projectId: PROJECT, machineId: MACHINE, sourceId: 'dc-north',
        sourceReference: 'proof:dc-north', sourceSha256: 'a'.repeat(64),
        from: FROM, to: AS_OF, shell: 'posix',
        trustedInvocationPrefixes: [[PROGRAM]],
        commandRules: [
          { prefix: ['read'], kind: 'agent_action' },
          { prefix: ['heartbeat'], kind: 'heartbeat' },
          { prefix: ['status'], kind: 'status_poll' },
        ],
        valueFlags: [], booleanFlags: [], captureLimit: 20,
        sourceClock: { format: 'MM/DD/YYYY, HH:mm:ss', utcOffset: '+02:00' },
      },
      capture: {
        since: FROM, requestedAt: AS_OF, completedAt: tick(AS_OF, 5000),
        toolName: 'start_process', maxResults: 20, retainedRecords: records.length,
        outputProjection: 'removed-before-persistence', originalOmissionCount: 2,
      },
      clockEvidence: {
        observedAt: '2026-07-15T10:59:30.000Z', from: FROM, to: AS_OF,
        utcOffset: '+02:00', evidenceRef: 'proof:declared-summer-clock',
      },
    }, {
      machineId: OFFLINE, status: 'unavailable', sourceId: 'dc-offline',
      evidenceRef: 'proof:offline-refusal', reason: 'SOURCE_READ_REFUSED: synthetic fixture',
    }],
    identities: [{
      id: ACTOR, name: 'Synthetic operator α', aliases: ['Operator α'],
      sessionType: 'unknown', parentId: null, evidenceRef: 'proof:identity-alpha',
      observedAt: '2026-07-14T09:00:00.000Z', nameStatus: 'confirmed',
    }],
    supplementalEvents: [], supplementalCoverage: [], roleSnapshot: null,
    scope: 'Explicit synthetic retained evidence only',
  };
}
function records(descriptor, values, limit = 20) {
  const source = descriptor.desktopCommander[0];
  source.records = values;
  source.capture.retainedRecords = values.length;
  source.capture.maxResults = limit;
  source.policy.captureLimit = limit;
  return descriptor;
}
function source(result, machineId = MACHINE) {
  const found = result.assembly.sources.filter(item => item.machineId === machineId);
  assert.equal(found.length, 1);
  return found[0];
}
function dcCoverage(result, machineId = MACHINE) {
  const found = result.observation.coverage.filter(item =>
    item.machineId === machineId && item.source === 'desktop-commander');
  assert.equal(found.length, 1);
  return found[0];
}
function invalid(change, label, code = 'OBSERVATION_RUN_INVALID') {
  const descriptor = fixture();
  change(descriptor);
  assert.throws(() => assemble(descriptor), { code }, label);
}
function roleFixture() {
  const descriptor = fixture();
  descriptor.roleSnapshot = {
    observedAt: ROLE_TIME, evidenceRef: ROLE_REF,
    coverage: { status: 'partial', expectedRoles: 7, scope: 'Supplied synthetic authority subset',
      reason: 'Other configured roles were not supplied', extraCoverage: { retain: true } },
    rows: [{
      id: 'build-verification', title: 'Build verification Ω', configured: true,
      criticality: 'critical', status: 'work', activeTasks: 2, unassignedTasks: 1,
      expiredAssignments: 1, unknownAssignments: 0,
      holders: [{ sessionUuid: HOLDER, name: 'Declared holder', assignmentId: 'current-lease',
        taskIds: ['task-live'], expiresAt: '2026-07-15T11:15:00.000Z' }],
      openTasks: [{
        id: 'task-expired', revision: 3, state: 'blocked', title: 'Retained task ＡＢＣ',
        declaredNextAction: '', assignmentState: 'expired',
        assignmentObservedAt: '2026-07-15T09:30:00.000Z',
        lastKnownAssignment: { id: 'old-lease', generation: null, sessionUuid: HOLDER,
          name: 'Historical holder', expiresAt: '2026-07-15T09:00:00.000Z' },
        extraTaskField: { keep: ['complete', 'text'] },
      }],
      openTasksCoverage: { status: 'partial', expected: 2, returned: 1, omitted: 1,
        scope: 'non-completed tasks in the supplied authority snapshot' },
      extraRoleField: { retain: ['unknown', null, 2] },
    }, {
      id: null, title: 'Unclassified work', configured: false, criticality: 'unknown',
      status: 'work', activeTasks: 1, unassignedTasks: 1,
      observedAt: '2026-07-15T10:58:00.000+00:00', evidenceRef: 'proof:row-specific',
      openTasks: [{ id: 'task-unclassified', state: 'open', declaredNextAction: 'Find an owner' }],
      openTasksCoverage: { status: 'partial', expected: 1, returned: 1, omitted: 0 },
    }],
  };
  return descriptor;
}
function supplementalEvent(source = 'git') {
  return { id: 'supplied-' + source, source, sourceId: 'qualified-' + source,
    machineId: MACHINE, occurredAt: FROM, actorId: OTHER, actorName: 'Qualified actor',
    kind: 'verified_result', action: 'Caller-qualified result', role: null, task: 'task-supplied',
    evidenceRef: 'proof:qualified-' + source, extraSuppliedField: { preserved: true } };
}
function supplementalCoverage(source = 'git') {
  return { machineId: MACHINE, source, from: FROM, to: AS_OF, status: 'partial',
    reason: 'READ_REFUSED_AFTER_RETAINED_EVENT', evidenceRef: 'proof:coverage-' + source,
    extraCoverageField: ['preserved', 1] };
}

test('one text descriptor produces deterministic observations and one common clock', () => {
  assert.equal(OBSERVATION_RUN_SCHEMA, SCHEMA);
  const descriptor = fixture(), text = encode(descriptor), originalParse = JSON.parse;
  let parseCalls = 0, first;
  JSON.parse = (...args) => { parseCalls++; return Reflect.apply(originalParse, JSON, args); };
  try { first = assembleAgentObservation(text); } finally { JSON.parse = originalParse; }
  assert.equal(parseCalls, 1, 'The public boundary parses the JSON string once.');
  assert.deepEqual(first, assembleAgentObservation(text));
  assert.equal(text, encode(descriptor));
  assert.deepEqual(Object.keys(first).sort(), ['assembly', 'observation']);
  assert.equal(first.observation.schema, 'shift.agent-evidence.v1');
  assert.equal(first.observation.projectId, PROJECT);
  assert.equal(first.observation.asOf, AS_OF);
  assert.equal(first.observation.timezone, 'Europe/Berlin');
  assert.deepEqual(first.observation.machines, [MACHINE, OFFLINE]);
  assert.equal(first.assembly.schema, 'shift.agent-observation-assembly.v1');
  assert.equal(first.assembly.runId, descriptor.runId);
  assert.equal(first.assembly.projectId, PROJECT);
  assert.equal(first.assembly.asOf, AS_OF);
  assert.equal(first.assembly.from, FROM);
  assert.equal(first.assembly.cutoffEvidenceRef, descriptor.cutoffEvidenceRef);
  assert.equal(first.assembly.descriptorDigest, usageDigest(descriptor));
  assert.equal(source(first).clockDisposition, 'applied');
  assert.ok(Array.isArray(first.assembly.limitations) && first.assembly.limitations.length > 0);
});

test('typed actions, eleven counters, retention gaps and output provenance are retained', () => {
  const descriptor = fixture(), result = assemble(descriptor), coverage = dcCoverage(result);
  assert.deepEqual(result.observation.events.map(event => event.kind),
    ['agent_action', 'heartbeat', 'status_poll']);
  assert.equal(result.observation.events[0].occurredAt, '2026-07-15T10:45:00.000Z');
  assert.ok(result.observation.events.every(event => event.outcome === 'unverified'));
  assert.ok(result.observation.events.every(event => event.kind !== 'verified_result'));
  assert.deepEqual(coverage.counts, { records: 4, inWindow: 4, outsideWindow: 0, unknownTime: 0,
    strong: 1, excluded: 2, unattributed: 1, omittedOutputs: 0, missingOutputs: 4,
    emittedEvents: 3, omittedEvents: 0 });
  assert.equal(coverage.status, 'partial');
  assert.equal(coverage.retentionLimitReached, false);
  assert.deepEqual(coverage.missingIntervals, [
    { from: FROM, to: '2026-07-15T10:44:59.999Z', reason: 'RETAINED_SPAN_START' },
    { from: '2026-07-15T10:48:00.001Z', to: AS_OF, reason: 'RETAINED_SPAN_END' },
  ]);
  assert.equal(source(result).normalization.inputSnapshot,
    usageDigest(descriptor.desktopCommander[0].records));
  assert.equal(source(result).normalization.declaredSourceSha256, 'a'.repeat(64));
  assert.equal(source(result).normalization.diagnosticCount, 1);
  assert.equal(source(result).normalization.diagnostics[0].originIndex, 14);
  assert.equal(source(result).normalization.diagnostics[0].reason, 'NO_EXPLICIT_ACTOR_FLAG');
  assert.equal(source(result).capture.originalOmissionCount, 2);
  assert.equal(coverage.counts.omittedOutputs, 0,
    'Removed outputs are not evidence of original producer omissions.');
  assert.equal(coverage.outputProjection.removedByCollector, null,
    'An output-free projection does not prove how many output fields a collector removed.');
  assert.ok(typeof coverage.outputProjection.removalCountReason === 'string' &&
    coverage.outputProjection.removalCountReason.length > 0);
  assert.deepEqual(source(result).clockEvidence, descriptor.desktopCommander[0].clockEvidence);
});

test('missing or inapplicable clock evidence leaves local time unknown while ISO remains usable', () => {
  const cases = [
    ['NO_CLOCK_POLICY', value => { delete value.policy.sourceClock; }],
    ['CLOCK_EVIDENCE_MISSING', value => { value.clockEvidence = null; }],
    ['CLOCK_EVIDENCE_INCOMPLETE', value => { delete value.clockEvidence.evidenceRef; }],
    ['CLOCK_OBSERVATION_OUTSIDE_WINDOW', value => { value.clockEvidence.observedAt = tick(FROM, -1); }],
    ['CLOCK_OBSERVATION_OUTSIDE_WINDOW', value => { value.clockEvidence.observedAt = tick(AS_OF, 1); }],
    ['CLOCK_INTERVAL_INCOMPLETE', value => { value.clockEvidence.from = tick(FROM, 1); }],
    ['CLOCK_INTERVAL_INCOMPLETE', value => { value.clockEvidence.to = tick(AS_OF, -1); }],
  ];
  for (const [reason, change] of cases) {
    const descriptor = records(fixture(), [
      row(21, '07/15/2026, 12:45:00'), row(22, '2026-07-15T12:55:00+02:00', 'read', OTHER),
    ]);
    change(descriptor.desktopCommander[0]);
    const result = assemble(descriptor);
    assert.equal(source(result).clockDisposition, 'unknown', reason);
    assert.equal(source(result).clockReason, reason);
    assert.equal(dcCoverage(result).counts.unknownTime, 1);
    assert.equal(dcCoverage(result).counts.strong, 1);
    assert.equal(result.observation.events.length, 1);
    assert.equal(result.observation.events[0].actorId, OTHER);
    assert.equal(result.observation.events[0].occurredAt, '2026-07-15T10:55:00.000Z');
  }
});

test('contradictory clocks, source bindings and capture query mismatches are rejected', () => {
  const cases = [
    ['project', d => { d.projectId = 'different-project'; }],
    ['foreign machine', d => { d.desktopCommander[0].machineId = 'foreign'; }],
    ['undeclared capture missing', d => { d.machines.push('third-machine'); }],
    ['duplicate declared machine', d => { d.machines.push(MACHINE); }],
    ['missing declared source', d => { d.desktopCommander.pop(); }],
    ['duplicate sourceId', d => { d.desktopCommander[1].sourceId = 'dc-north'; }],
    ['policy from', d => { d.desktopCommander[0].policy.from = tick(FROM, 1); }],
    ['policy to', d => { d.desktopCommander[0].policy.to = tick(AS_OF, -1); }],
    ['query since', d => { d.desktopCommander[0].capture.since = tick(FROM, 1); }],
    ['query before cutoff', d => { d.desktopCommander[0].capture.requestedAt = tick(AS_OF, -1); }],
    ['completion before request', d => { d.desktopCommander[0].capture.completedAt = tick(AS_OF, -1); }],
    ['retained count', d => { d.desktopCommander[0].capture.retainedRecords = 0; }],
    ['limit binding', d => { d.desktopCommander[0].capture.maxResults = 19; }],
    ['projection', d => { d.desktopCommander[0].capture.outputProjection = 'retained'; }],
    ['negative omission count', d => { d.desktopCommander[0].capture.originalOmissionCount = -1; }],
    ['contradictory offset', d => { d.desktopCommander[0].clockEvidence.utcOffset = '+01:00'; }],
    ['callback option', d => { d.desktopCommander[0].policy.timeNormalizer = 'forbidden'; }],
    ['display timezone', d => { d.timezone = 'Not/A_Zone'; }],
    ['output even null', d => { d.desktopCommander[0].records[0].event.output = null; }],
    ['contradictory captured tool', d => { d.desktopCommander[0].records[0].event.toolName = 'read_file'; }],
    ['malformed captured event', d => { d.desktopCommander[0].records[0].event = null; }],
    ['unavailable with records', d => { d.desktopCommander[1].records = []; }],
  ];
  for (const [label, change] of cases) invalid(change, label);
});

test('unavailable sources retain refusal and interval without inventing agent activity', () => {
  const descriptor = fixture();
  descriptor.machines = [OFFLINE];
  descriptor.desktopCommander = [descriptor.desktopCommander[1]];
  descriptor.identities = [];
  const result = assemble(descriptor), coverage = dcCoverage(result, OFFLINE);
  assert.deepEqual(result.observation.events, []);
  assert.deepEqual(result.observation.identities, []);
  assert.equal(coverage.status, 'unavailable');
  assert.equal(coverage.from, FROM);
  assert.equal(coverage.to, AS_OF);
  assert.equal(coverage.reason, descriptor.desktopCommander[0].reason);
  assert.equal(coverage.evidenceRef, 'proof:offline-refusal');
  assert.equal(source(result, OFFLINE).clockDisposition, 'unavailable');
  assert.equal(source(result, OFFLINE).clockReason, 'SOURCE_UNAVAILABLE');
  assert.equal(source(result, OFFLINE).capture, null);
  assert.equal(source(result, OFFLINE).clockEvidence, null);
  assert.equal(source(result, OFFLINE).normalization, null);
  assert.deepEqual(result.observation.roles, []);
  assert.equal(result.observation.roleCoverage.status, 'unavailable');
});

test('qualified supplemental sources preserve kinds, proof, fields and boundary times', () => {
  const descriptor = fixture();
  descriptor.supplementalEvents = [
    supplementalEvent('git'),
    { ...supplementalEvent('files'), occurredAt: AS_OF, kind: 'file_indication' },
    { ...supplementalEvent('usage'), occurredAt: '2026-07-15T10:30:00.000Z', kind: 'heartbeat' },
  ];
  descriptor.supplementalCoverage = ['git', 'files', 'usage'].map(supplementalCoverage);
  const result = assemble(descriptor);
  assert.deepEqual(result.observation.events.filter(event => event.source !== 'desktop-commander'),
    descriptor.supplementalEvents);
  assert.deepEqual(result.observation.coverage.filter(item => item.source !== 'desktop-commander'),
    descriptor.supplementalCoverage);
});

test('supplemental DC or native history and out-of-scope evidence cannot bypass source binding', () => {
  const eventCases = [
    ['DC', event => { event.source = 'desktop-commander'; }],
    ['native history', event => { event.source = 'native-history'; }],
    ['foreign machine', event => { event.machineId = 'other-machine'; }],
    ['before', event => { event.occurredAt = tick(FROM, -1); }],
    ['after', event => { event.occurredAt = tick(AS_OF, 1); }],
    ['invalid time', event => { event.occurredAt = 'not-a-time'; }],
  ];
  for (const [label, change] of eventCases) invalid(d => {
    const event = supplementalEvent(); change(event); d.supplementalEvents = [event];
  }, 'supplemental event ' + label);
  const coverageCases = [
    ['DC', item => { item.source = 'desktop-commander'; }],
    ['foreign machine', item => { item.machineId = 'other-machine'; }],
    ['before', item => { item.from = tick(FROM, -1); }],
    ['after', item => { item.to = tick(AS_OF, 1); }],
  ];
  for (const [label, change] of coverageCases) invalid(d => {
    const item = supplementalCoverage(); change(item); d.supplementalCoverage = [item];
  }, 'supplemental coverage ' + label);
});

test('historical identity metadata remains exact and does not infer a type or parent', () => {
  const descriptor = fixture();
  descriptor.identities.push({ id: OTHER, name: 'Declared daughter', aliases: [],
    sessionType: 'daughter', parentId: null, parentNameClaim: 'An unbound parent name',
    evidenceRef: 'proof:qualified-lineage', at: '2025-11-01T10:00:00.000Z' });
  assert.deepEqual(assemble(descriptor).observation.identities, descriptor.identities);
  for (const field of ['observedAt', 'at']) invalid(d => {
    d.identities[0][field] = tick(AS_OF, 1);
  }, 'future identity ' + field);
});

test('all role, null-bucket, open-task and lease fields survive with only missing metadata added', () => {
  const descriptor = roleFixture(), before = structuredClone(descriptor.roleSnapshot);
  const result = assemble(descriptor), withoutRoles = fixture();
  assert.deepEqual(result.observation.roles, before.rows.map(item => ({
    ...item, observedAt: item.observedAt ?? ROLE_TIME, evidenceRef: item.evidenceRef ?? ROLE_REF,
  })));
  assert.deepEqual(result.observation.roleCoverage,
    { ...before.coverage, observedAt: ROLE_TIME, evidenceRef: ROLE_REF });
  assert.equal(result.observation.roles[1].id, null);
  assert.deepEqual(result.observation.roles[0].openTasks, before.rows[0].openTasks);
  assert.deepEqual(result.observation.roles[0].openTasksCoverage, before.rows[0].openTasksCoverage);
  assert.deepEqual(result.observation.events, assemble(withoutRoles).observation.events);
  assert.deepEqual(result.observation.identities, descriptor.identities);
  assert.ok(result.observation.events.every(event => event.actorId !== HOLDER));
});

test('equivalent role times are preserved while future or conflicting snapshot instants are rejected', () => {
  const descriptor = roleFixture(), equivalent = '2026-07-15T10:58:00.000+00:00';
  descriptor.roleSnapshot.rows[0].observedAt = equivalent;
  descriptor.roleSnapshot.rows[0].evidenceRef = 'proof:existing-row';
  descriptor.roleSnapshot.coverage.observedAt = equivalent;
  descriptor.roleSnapshot.coverage.evidenceRef = 'proof:existing-coverage';
  const result = assemble(descriptor);
  assert.equal(result.observation.roles[0].observedAt, equivalent);
  assert.equal(result.observation.roles[0].evidenceRef, 'proof:existing-row');
  assert.deepEqual(result.observation.roleCoverage, descriptor.roleSnapshot.coverage);
  assert.equal(result.observation.roles[0].openTasks[0].assignmentObservedAt,
    '2026-07-15T09:30:00.000Z');
  const changes = [
    d => { d.roleSnapshot.observedAt = tick(AS_OF, 1); },
    d => { d.roleSnapshot.rows[0].observedAt = tick(ROLE_TIME, -1); },
    d => { d.roleSnapshot.coverage.observedAt = tick(ROLE_TIME, 1); },
  ];
  for (const change of changes) {
    const bad = roleFixture(); change(bad);
    assert.throws(() => assemble(bad), { code: 'OBSERVATION_RUN_INVALID' });
  }
});

test('normalizer omissions stay explicit and are not silently trimmed again by assembly', () => {
  const descriptor = records(fixture(), Array.from({ length: 60 },
    (_, index) => row(index, '2026-07-15T10:30:00.000Z')), 60);
  descriptor.desktopCommander[0].policy.maxOutputBytes = 4096;
  const result = assemble(descriptor), coverage = dcCoverage(result), metadata = source(result).normalization;
  assert.equal(coverage.counts.records, 60);
  assert.equal(coverage.counts.strong, 60);
  assert.equal(coverage.counts.missingOutputs, 60);
  assert.equal(coverage.counts.omittedOutputs, 0);
  assert.ok(coverage.counts.omittedEvents > 0);
  assert.equal(coverage.counts.emittedEvents + coverage.counts.omittedEvents, 60);
  assert.equal(result.observation.events.length, coverage.counts.emittedEvents);
  assert.equal(metadata.omittedEventsByKind.agent_action, coverage.counts.omittedEvents);
  assert.equal(coverage.retentionLimitReached, true);
});


test('capture filter validation preserves normalizer diagnostics for duplicate origins and ambiguous commands', () => {
  const descriptor = records(fixture(), [
    row(40, '2026-07-15T10:30:00.000Z'),
    row(40, '2026-07-15T10:31:00.000Z', 'read', OTHER),
    row(41, '2026-07-15T10:32:00.000Z'),
  ]);
  descriptor.desktopCommander[0].records[2].event.arguments.command += " 'unterminated";
  const result = assemble(descriptor), coverage = dcCoverage(result), metadata = source(result).normalization;
  assert.equal(coverage.counts.records, 3);
  assert.equal(coverage.counts.inWindow, 3);
  assert.equal(coverage.counts.unattributed, 3);
  assert.equal(coverage.counts.strong, 0);
  assert.equal(coverage.counts.emittedEvents, 0);
  assert.deepEqual(result.observation.events, []);
  assert.equal(metadata.diagnosticCount, 3);
  assert.deepEqual(metadata.diagnostics.map(item => item.reason),
    ['INVALID_OR_DUPLICATE_ORIGIN_INDEX', 'INVALID_OR_DUPLICATE_ORIGIN_INDEX', 'UNCLOSED_QUOTE']);
});

test('the public boundary rejects host objects, invalid JSON and recognized synthetic credentials', () => {
  let coerced = 0;
  const hostObject = { toString() { coerced++; return encode(fixture()); } };
  for (const value of [hostObject, null, 42, [], Buffer.from('{}'), '{', '[]'])
    assert.throws(() => assembleAgentObservation(value), { code: 'OBSERVATION_RUN_INVALID' });
  assert.equal(coerced, 0);
  invalid(d => { delete d.scope; }, 'required scope');
  const descriptor = roleFixture(), signature = 'ghp_' + 'A'.repeat(36);
  descriptor.roleSnapshot.rows[0].openTasks[0].declaredNextAction = signature;
  assert.throws(() => assemble(descriptor), error => {
    assert.equal(error.code, 'OBSERVATION_SENSITIVE_DATA');
    assert.equal(error.message.includes(signature), false);
    return true;
  });
});

test('aggregate coverage keeps each DC row and remains consumable at the row limit', () => {
  const descriptor = fixture();
  descriptor.supplementalCoverage = Array.from({ length: 4094 }, (_, index) => ({
    machineId: MACHINE, source: 'git', sourceId: 'g' + index,
    from: FROM, to: AS_OF, status: 'partial', reason: 'Retained subset',
    evidenceRef: 'proof:g' + index,
  }));
  const { observation } = assemble(descriptor);
  assert.equal(observation.coverage.length, 4096);
  assert.deepEqual(observation.coverage.slice(0, 2).map(item => [item.machineId, item.source]),
    [[MACHINE, 'desktop-commander'], [OFFLINE, 'desktop-commander']]);
  assert.deepEqual(observation.coverage.slice(2), descriptor.supplementalCoverage);
  assert.equal(buildAgentCensus(observation, { asOf: AS_OF, timezone: 'UTC' }).schema,
    'shift.agent-census.v1');

  const extra = { ...descriptor.supplementalCoverage[0], sourceId: 'extra',
    evidenceRef: 'proof:extra' };
  const oversized = { ...observation, coverage: [...observation.coverage, extra] };
  assert.ok(Buffer.byteLength(encode(oversized) + '\n', 'utf8') < 1024 * 1024,
    'The 4097-row case must fit the byte bound and expose only the aggregate row limit.');
  descriptor.supplementalCoverage.push(extra);
  assert.throws(() => assemble(descriptor), { code: 'OBSERVATION_OUTPUT_LIMIT' });
});

test('a final observation above one MiB is refused by UTF-8 bytes without truncating full role text', () => {
  const descriptor = roleFixture();
  descriptor.roleSnapshot.rows[0].openTasks[0].declaredNextAction = '◆'.repeat(360000);
  const text = encode(descriptor);
  assert.ok(text.length < 1024 * 1024);
  assert.ok(Buffer.byteLength(text, 'utf8') > 1024 * 1024);
  assert.ok(Buffer.byteLength(text, 'utf8') < 32 * 1024 * 1024);
  assert.throws(() => assembleAgentObservation(text), { code: 'OBSERVATION_OUTPUT_LIMIT' });
});

test('descriptor size is bounded by UTF-8 bytes before parsing the oversized JSON', () => {
  const descriptor = roleFixture();
  descriptor.roleSnapshot.rows[0].openTasks[0].declaredNextAction =
    '◆'.repeat(Math.ceil(32 * 1024 * 1024 / 3));
  const text = encode(descriptor);
  assert.ok(text.length < 32 * 1024 * 1024);
  assert.ok(Buffer.byteLength(text, 'utf8') > 32 * 1024 * 1024);
  assert.throws(() => assembleAgentObservation(text), { code: 'OBSERVATION_RUN_LIMIT' });
});
