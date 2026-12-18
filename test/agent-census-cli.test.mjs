import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { runAgentCensusCLI } from '../src/agent-census-cli.mjs';
import { buildAgentCensus } from '../src/agent-census.mjs';
import { runCLI } from '../src/cli.mjs';

const asOf = '2026-12-07T06:45:00.000Z';
const actorId = '11111111-1111-4111-8111-111111111111';
const sha = value => createHash('sha256').update(value).digest('hex');
const entry = fileURLToPath(new URL('../bin/nomera-shift.mjs', import.meta.url));
function evidence() {
  return {
    schema: 'shift.agent-evidence.v1', projectId: 'census-fixture', asOf, timezone: 'Europe/Berlin', machines: ['host-a'],
    identities: [{ id: actorId, name: 'Worker One', aliases: ['Worker1'], sessionType: 'mother', parentId: null,
      observedAt: '2026-12-07T06:00:00.000Z', evidenceRef: 'registration:one' }],
    events: [{ id: 'command-one', source: 'desktop-commander', sourceId: 'history-a', machineId: 'host-a',
      occurredAt: '2026-12-07T06:35:00.000Z', actorId, actorName: 'Worker One', kind: 'agent_action',
      action: 'Inspect the existing artifact.', role: 'review', task: 'task-one', evidenceRef: 'history-a:12' }],
    coverage: ['git', 'files', 'desktop-commander'].map(source => ({
      machineId: 'host-a', source, from: '2026-12-07T05:45:00.000Z', to: asOf,
      status: 'complete', reason: null, evidenceRef: source + ':captured',
    })), roles: [],
  };
}
async function stdin(data = evidence(), flags = {}, deps = {}) {
  const result = await runAgentCensusCLI({ positional: ['agents', 'summary'],
    flags: { input: '-', 'project-id': 'census-fixture', 'as-of': asOf, ...flags } }, {
      readInput: async () => Buffer.from(typeof data === 'string' ? data : JSON.stringify(data)),
      loadProfile: () => assert.fail('stdin must not discover or open any profile'), ...deps,
    });
  assert.ok(Buffer.byteLength(result.output) <= 2048);
  return { ...result, value: JSON.parse(result.output) };
}
function fixture(t, changes = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-census-cli-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  fs.mkdirSync(path.join(root, '.nomera-shift'));
  fs.mkdirSync(path.join(root, 'evidence'));
  const config = {
    schemaVersion: 1, projectId: 'census-fixture', storage: { adapter: 'sqlite', file: 'coordination.sqlite',
      helperPath: path.join(root, 'never-resolve-missing-helper'), helperSha256: '0'.repeat(64) },
    artifactRoots: ['deliberately-absent-artifacts'], acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    policy: { allowWaitRelease: false }, sourceRead: { roots: ['evidence'] }, ...changes,
  };
  const profile = path.join(root, '.nomera-shift', 'profile.json');
  fs.writeFileSync(profile, JSON.stringify(config));
  const file = path.join(root, 'evidence', 'observation.json');
  fs.writeFileSync(file, JSON.stringify(evidence()));
  return { root, file, profile };
}

test('stdin projects all nested windows without opening a project or task store', async () => {
  const result = await stdin();
  assert.equal(result.exitCode, 0, result.output);
  assert.deepEqual(result.value.windows.map(w => [w.minutes, w.mothers, w.daughters, w.unknown, w.total]),
    [[60, 1, 0, 0, 1], [30, 1, 0, 0, 1], [15, 1, 0, 0, 1]]);
});

test('supplied data is explicitly project-bound and never silently replaced', async () => {
  const result = await stdin({ ...evidence(), projectId: 'other-project' });
  assert.equal(result.value.error.code, 'CENSUS_PROJECT_MISMATCH');
  const collision = await stdin(evidence(), { source: 'untrusted.json' });
  assert.equal(collision.value.error.code, 'CENSUS_INPUT_REQUIRED');
  const rawProfile = await stdin(evidence(), { project: 'somewhere' });
  assert.equal(rawProfile.value.error.code, 'CENSUS_INPUT_INVALID');
});

test('invalid input, byte limits and checksum changes fail without exposing supplied bodies', async () => {
  assert.equal((await stdin('{broken')).value.error.code, 'CENSUS_INPUT_INVALID');
  assert.equal((await stdin('x'.repeat(1024 * 1024 + 1))).value.error.code, 'CENSUS_INPUT_TOO_LARGE');
  assert.equal((await stdin(evidence(), { sha256: '0'.repeat(64) })).value.error.code, 'CENSUS_INPUT_CHANGED');
  const bad = await stdin(evidence(), {}, { readInput: async () => Buffer.from([0xc3, 0x28]) });
  assert.equal(bad.value.error.code, 'CENSUS_INPUT_INVALID');
});

test('stdin sensitive material is rejected and error text does not repeat it', async () => {
  const marker = '-----BEGIN ' + 'PRIVATE KEY-----\n' + 'A'.repeat(48) + '\n-----END PRIVATE KEY-----';
  const data = { ...evidence(), accidentalSecret: marker };
  const result = await stdin(data);
  assert.equal(result.value.error.code, 'CENSUS_INPUT_SENSITIVE');
  assert.ok(!result.output.includes(marker));
});

test('source route keeps existing policy and does not resolve helpers or initialize storage', async t => {
  const f = fixture(t);
  const before = fs.readFileSync(f.profile);
  const result = await runCLI(['agents', 'summary', '--source', 'evidence/observation.json',
    '--project', f.root, '--as-of', asOf], { openStore: () => assert.fail('No task store may open.') });
  assert.equal(result.exitCode, 0, result.output);
  assert.deepEqual(fs.readFileSync(f.profile), before);
  assert.deepEqual(fs.readdirSync(path.join(f.root, '.nomera-shift')), ['profile.json']);
  assert.ok(!fs.existsSync(path.join(f.root, 'deliberately-absent-artifacts')));
});

test('source denial is final for the attempt and has no stdin or other reader fallback', async t => {
  const f = fixture(t);
  const result = await runAgentCensusCLI({ positional: ['agents', 'summary'], flags: {
    source: '.nomera-shift/profile.json', project: f.root, 'as-of': asOf,
  } }, { readInput: () => assert.fail('A source refusal must not read stdin.') });
  assert.equal(result.exitCode, 1);
  assert.match(JSON.parse(result.output).error.code, /^SOURCE_READ_/);
  assert.ok(!result.output.includes('never-resolve-missing-helper'));
});

test('census does not extend source-only profiles into a new operation', async t => {
  const f = fixture(t);
  fs.writeFileSync(f.profile, JSON.stringify({
    schemaVersion: 1, kind: 'source-only', projectId: 'census-fixture', sourceRead: { roots: ['evidence'] },
  }));
  const result = await runCLI(['agents', 'summary', '--source', 'evidence/observation.json', '--project', f.root, '--as-of', asOf]);
  assert.equal(JSON.parse(result.output).error.code, 'SOURCE_ONLY_OPERATION_REFUSED');
});

test('source input checksum pins the actual bytes and no report export is created', async t => {
  const f = fixture(t);
  const digest = sha(fs.readFileSync(f.file));
  const args = ['agents', 'summary', '--source', 'evidence/observation.json', '--project', f.root, '--as-of', asOf, '--sha256', digest];
  assert.equal((await runCLI(args)).exitCode, 0);
  fs.appendFileSync(f.file, '\n');
  const changed = await runCLI(args);
  assert.equal(changed.exitCode, 1);
  assert.match(JSON.parse(changed.output).error.code, /(?:SHA|HASH|CHANGED|MISMATCH)/);
  assert.deepEqual(fs.readdirSync(path.join(f.root, '.nomera-shift')), ['profile.json']);
});

test('standard installed-shaped entry consumes stdin with bounded UTF-8 output', () => {
  const run = spawnSync(process.execPath, [entry, 'agents', 'summary', '--input', '-', '--project-id', 'census-fixture',
    '--as-of', asOf], { input: JSON.stringify(evidence()), encoding: 'utf8', windowsHide: true, timeout: 10000 });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  assert.equal(JSON.parse(run.stdout).windows[0].total, 1);
  assert.ok(Buffer.byteLength(run.stdout) <= 2048);
});

test('CLI argument validation and help retain their short response budget', async () => {
  const help = await runCLI(['agents', '--help']);
  assert.equal(help.exitCode, 0);
  assert.ok(Buffer.byteLength(help.output) <= 2048);
  const global = await runCLI(['--help']);
  assert.equal(global.exitCode, 0, global.output);
  assert.ok(Buffer.byteLength(global.output) <= 2048);
  const invalid = await stdin(evidence(), { 'freshness-minutes': '1.5' });
  assert.equal(invalid.value.error.code, 'CENSUS_OPTION_INVALID');
  const unknown = await stdin(evidence(), { unexpected: 'value' });
  assert.equal(unknown.value.error.code, 'OPTION_UNKNOWN');
});

test('a declared mother name is preserved without inventing its session identity', () => {
  const data = evidence();
  data.identities[0].sessionType = 'daughter';
  data.identities[0].parentName = 'Mother label only';
  const report = buildAgentCensus(data, { asOf });
  assert.equal(report.roster[0].sessionType, 'daughter');
  assert.equal(report.roster[0].parentId, null);
  assert.equal(report.roster[0].parentName, null);
  assert.equal(report.roster[0].parentage, 'unknown');
  assert.equal(report.roster[0].parentNameClaim, 'Mother label only');
  assert.equal(report.windows[0].daughters, 1);
});

async function completeSection(args) {
  let offset = 0, snapshot = null, text = '';
  for (let pages = 0; pages < 100; pages++) {
    const result = await runCLI([...args, '--offset', String(offset), ...(snapshot ? ['--snapshot', snapshot] : [])]);
    assert.equal(result.exitCode, 0, result.output);
    const page = JSON.parse(result.output);
    assert.ok(Buffer.byteLength(result.output) <= 2048);
    snapshot ??= page.snapshot;
    assert.equal(page.snapshot, snapshot);
    text += page.chunk;
    if (page.nextOffset === null) return JSON.parse(text);
    assert.ok(page.nextOffset > offset);
    offset = page.nextOffset;
  }
  assert.fail('Census section did not make bounded progress.');
}

test('requested but unconfigured Usage is visible as unavailable auxiliary evidence', async t => {
  const f = fixture(t);
  const section = await completeSection(['agents', 'page', '--source', 'evidence/observation.json',
    '--project', f.root, '--as-of', asOf, '--section', 'coverage', '--usage', 'yes']);
  assert.equal(section.coverage.auxiliary.length, 1);
  assert.equal(section.coverage.auxiliary[0].status, 'unavailable');
  assert.equal(section.coverage.auxiliary[0].reason, 'USAGE_NOT_CONFIGURED');
  assert.deepEqual(fs.readdirSync(path.join(f.root, '.nomera-shift')), ['profile.json']);
});

test('an optional unusable Usage configuration preserves the census and exposes its gap', async t => {
  const f = fixture(t, { usage: {} });
  const result = await runCLI(['agents', 'summary', '--source', 'evidence/observation.json',
    '--project', f.root, '--as-of', asOf, '--usage', 'yes']);
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(JSON.parse(result.output).windows[0].total, 1);
  const section = await completeSection(['agents', 'page', '--source', 'evidence/observation.json',
    '--project', f.root, '--as-of', asOf, '--section', 'coverage', '--usage', 'yes']);
  assert.equal(section.coverage.auxiliary[0].status, 'unavailable');
  assert.match(section.coverage.auxiliary[0].reason, /^USAGE_READ_UNAVAILABLE:/);
  assert.deepEqual(fs.readdirSync(path.join(f.root, '.nomera-shift')), ['profile.json']);
});

test('an absent role catalogue is unknown, while an explicitly observed empty catalogue is distinct', () => {
  const data = evidence();
  let report = buildAgentCensus(data, { asOf });
  assert.equal(report.roleCoverage.status, 'unavailable');
  assert.equal(report.roleCoverage.reason, 'ROLE_CATALOGUE_NOT_SUPPLIED');
  data.roleCoverage = { status: 'complete', expectedRoles: 0, observedAt: asOf, evidenceRef: 'role-list:empty' };
  report = buildAgentCensus(data, { asOf });
  assert.equal(report.roleCoverage.status, 'complete');
  data.roleCoverage.expectedRoles = 5;
  report = buildAgentCensus(data, { asOf });
  assert.equal(report.roleCoverage.status, 'partial');
  assert.equal(report.roleCoverage.reason, 'ROLE_CATALOGUE_COUNT_MISMATCH');
  data.roleCoverage.observedAt = '2026-12-07T06:45:00.001Z';
  report = buildAgentCensus(data, { asOf });
  assert.equal(report.roleCoverage.status, 'unavailable');
  assert.equal(report.roleCoverage.reason, 'ROLE_CATALOGUE_OBSERVATION_UNVERIFIED');
});

test('raw source counters remain separate from normalized events and unique agent counts', () => {
  const data = evidence();
  data.coverage[2].status = 'partial';
  data.coverage[2].counts = { records: 1000, inWindow: 900, strong: 1, excluded: 9, unattributed: 890, omittedOutputs: 22 };
  const report = buildAgentCensus(data, { asOf });
  const source = report.coverage.sources.find(row => row.source === 'desktop-commander');
  assert.equal(source.observations[0].counts.unattributed, 890);
  assert.match(source.observations[0].countsScope, /not agent counts/);
  assert.equal(report.windows[0].total, 1);
  assert.equal(report.unknownActivity.counts.unattributed, 0);
  assert.equal(source.observations[0].from, '2026-12-07T05:45:00.000Z');
  data.coverage[2].counts.unattributed = -1;
  assert.equal(buildAgentCensus(data, { asOf }).coverage.sources.find(row => row.source === 'desktop-commander')
    .observations[0].counts.unattributed, null);
});

test('unclassified work survives the native null-ID role bucket without becoming a configured role', async () => {
  const data = evidence();
  const common = { observedAt: asOf, evidenceRef: 'role-list:snapshot', configured: true,
    criticality: 'high', holders: [], unassignedTasks: 0, expiredAssignments: 0, unknownAssignments: 0 };
  data.roles = [
    { ...common, id: 'release', activeTasks: 1, status: 'covered' },
    { ...common, id: 'backup', activeTasks: 1, status: 'covered' },
    { ...common, id: 'acceptance', activeTasks: 0, status: 'no_work' },
    { ...common, id: null, title: null, configured: false, criticality: null, status: 'unknown',
      activeTasks: 2, expiredAssignments: 2 },
  ];
  data.roleCoverage = { status: 'complete', expectedRoles: 3, observedAt: asOf, evidenceRef: 'catalogue:three' };
  const report = buildAgentCensus(data, { asOf });
  assert.equal(report.roles.length, 4);
  assert.equal(report.roles.reduce((n, role) => n + role.activeTasks, 0), 4);
  assert.equal(report.roles.reduce((n, role) => n + role.expiredAssignments, 0), 2);
  const bucket = report.roles.find(role => role.id === null);
  assert.equal(bucket.classification, 'unclassified-work');
  assert.equal(bucket.configured, false);
  assert.equal(bucket.criticality, null);
  assert.equal(bucket.pickupRequired, null);
  assert.equal(bucket.pickupState, 'review-expired');
  assert.equal(report.excluded.byReason.ROLE_INVALID, undefined);
  assert.equal(report.roleCoverage.observedRoles, 3);
  assert.equal(report.roleCoverage.observedRows, 4);
  assert.equal(report.roleCoverage.unclassifiedWorkRows, 1);
  assert.equal(report.roleCoverage.status, 'complete');
  const summary = await stdin(data);
  assert.equal(summary.value.roles.total, 4);
  assert.equal(summary.value.roles.configured, 3);
  assert.equal(summary.value.roles.unclassifiedWork, 1);
});

test('a null role cannot bind unrelated actor activity without an explicit task and current assignment', () => {
  const data = evidence();
  data.events[0].role = null;
  data.events[0].assignmentId = 'assignment-current';
  data.roles = [{ id: null, configured: false, status: 'unknown', criticality: null,
    activeTasks: 1, unassignedTasks: 0, expiredAssignments: 0, unknownAssignments: 0,
    observedAt: asOf, evidenceRef: 'role-list:unclassified',
    holders: [{ sessionUuid: actorId, assignmentId: 'assignment-current', taskIds: [],
      expiresAt: '2026-12-07T07:45:00.000Z' }] }];
  let holder = buildAgentCensus(data, { asOf }).roles[0].holders[0];
  assert.equal(holder.lastAction, null);
  assert.equal(holder.assignmentActivityStatus, 'unknown');
  data.roles[0].holders[0].taskIds = ['task-one'];
  data.events[0].assignmentId = 'assignment-old';
  holder = buildAgentCensus(data, { asOf }).roles[0].holders[0];
  assert.equal(holder.activityStatus, 'recent-action-observed');
  assert.equal(holder.assignmentActivityStatus, 'unknown');
  data.events[0].assignmentId = 'assignment-current';
  holder = buildAgentCensus(data, { asOf }).roles[0].holders[0];
  assert.equal(holder.assignmentActivityStatus, 'confirmed');
  assert.equal(holder.activityBinding, 'actor-and-task');
});

test('collector omissions and exact retained-history boundaries survive census pagination', async t => {
  const f = fixture(t);
  const data = evidence();
  const dc = data.coverage[2];
  dc.status = 'partial';
  dc.counts = { records: 10, inWindow: 8, outsideWindow: 1, unknownTime: 1,
    strong: 4, excluded: 1, unattributed: 3, omittedOutputs: 2, missingOutputs: 3,
    emittedEvents: 1, omittedEvents: 4 };
  dc.retainedFrom = '2026-12-07T06:35:00.000Z';
  dc.retainedTo = '2026-12-07T06:40:00.000Z';
  dc.missingIntervals = [
    { from: dc.from, to: '2026-12-07T06:34:59.999Z', reason: 'RETAINED_SPAN_START' },
    { from: '2026-12-07T06:40:00.001Z', to: dc.to, reason: 'RETAINED_SPAN_END' },
  ];
  fs.writeFileSync(f.file, JSON.stringify(data));
  const section = await completeSection(['agents', 'page', '--source', 'evidence/observation.json',
    '--project', f.root, '--as-of', asOf, '--section', 'coverage']);
  const observation = section.coverage.sources.find(row => row.source === 'desktop-commander').observations[0];
  assert.deepEqual(observation.counts, dc.counts);
  assert.equal(observation.retention.status, 'reported');
  assert.equal(observation.retention.completeHistoryProven, false);
  assert.equal(observation.retention.missingIntervals[0].to, '2026-12-07T06:34:59.999Z');
  assert.equal(observation.retention.missingIntervals[1].from, '2026-12-07T06:40:00.001Z');
  assert.equal(buildAgentCensus(data, { asOf }).windows[0].total, 1);
  dc.status = 'complete';
  assert.equal(buildAgentCensus(data, { asOf }).coverage.sources.find(row => row.source === 'desktop-commander').status, 'partial');
  dc.missingIntervals[0].from = '2026-12-07T05:00:00.000Z';
  assert.equal(buildAgentCensus(data, { asOf }).coverage.sources.find(row => row.source === 'desktop-commander').status, 'partial');
  const invalid = buildAgentCensus(data, { asOf }).coverage.sources.find(row => row.source === 'desktop-commander').observations[0];
  assert.equal(invalid.retention.status, 'invalid');
  assert.equal(invalid.retention.missingIntervals.length, 1);
  assert.equal(invalid.retention.completeHistoryProven, false);
});

test('declared complete coverage cannot hide omitted normalized events or unknown source clocks', () => {
  const data = evidence();
  data.coverage[2].counts = { omittedEvents: 2, unknownTime: 1, missingOutputs: 3 };
  let report = buildAgentCensus(data, { asOf });
  let source = report.coverage.sources.find(row => row.source === 'desktop-commander');
  assert.equal(report.coverage.complete, false);
  assert.equal(source.status, 'partial');
  assert.deepEqual(source.reasons, ['NORMALIZED_EVENTS_OMITTED']);
  data.coverage[2].counts.omittedEvents = 0;
  source = buildAgentCensus(data, { asOf }).coverage.sources.find(row => row.source === 'desktop-commander');
  assert.equal(source.status, 'partial');
  assert.deepEqual(source.reasons, ['SOURCE_RECORD_TIMES_UNKNOWN']);
  data.coverage[2].counts.unknownTime = 0;
  source = buildAgentCensus(data, { asOf }).coverage.sources.find(row => row.source === 'desktop-commander');
  assert.equal(source.status, 'complete');
  assert.equal(source.observations[0].counts.missingOutputs, 3);
});
