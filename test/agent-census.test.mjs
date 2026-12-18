import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAgentCensus, censusSummary, censusPage } from '../src/agent-census.mjs';
import { summarizeRoles } from '../src/roles.mjs';

const AS_OF = '2026-12-07T06:45:00.000Z';
const UUID = n => 'a1b2c3d4-e5f6-4789-8abc-' + String(n).padStart(12, '0');
const ago = (minutes, millis = 0, asOf = AS_OF) =>
  new Date(Date.parse(asOf) - minutes * 60_000 + millis).toISOString();
const identity = (n, sessionType = 'mother', extra = {}) => ({
  id: UUID(n), name: 'Agent ' + n, aliases: [], sessionType,
  parentId: null, evidenceRef: 'identity:' + n, observedAt: ago(90), ...extra,
});
const event = (id, actorId, minutes, extra = {}) => ({
  id, source: 'desktop-commander', sourceId: 'history-a', machineId: 'machine-a',
  occurredAt: ago(minutes), actorId, actorName: null, kind: 'agent_action',
  action: 'Source change inspected', role: 'development', task: 'task-a',
  evidenceRef: 'event:' + id, ...extra,
});
function fixture({ identities = [], events = [], machines = ['machine-a'], coverage, roles = [] } = {}) {
  return {
    schema: 'shift.agent-evidence.v1', projectId: 'census-test', machines,
    identities, events, roles, coverage: coverage ?? machines.flatMap(machineId =>
      ['git', 'files', 'desktop-commander'].map(source => ({
        machineId, source, from: ago(60), to: AS_OF, status: 'complete',
        reason: null, evidenceRef: 'coverage:' + machineId + ':' + source,
      }))),
  };
}
const build = (input, options = {}) => buildAgentCensus(input, { asOf: AS_OF, timezone: 'Europe/Berlin', ...options });
const window = (report, minutes) => {
  const { from, to, ...counts } = report.windows.find(row => row.minutes === minutes);
  return counts;
};
const member = (report, id) => report.roster.find(row => row.id === id);
function checkCountsMatchRoster(report) {
  for (const minutes of [60, 30, 15]) {
    const rows = report.roster.filter(row => row.windows.includes(minutes));
    assert.deepEqual(window(report, minutes), {
      minutes,
      mothers: rows.filter(row => row.sessionType === 'mother').length,
      daughters: rows.filter(row => row.sessionType === 'daughter').length,
      unknown: rows.filter(row => row.sessionType === 'unknown').length,
      total: rows.length,
    });
  }
}
function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

test('one inclusive cutoff produces nested windows and separate session-type counts', () => {
  const input = fixture({
    identities: [identity(1), identity(2, 'daughter', { parentId: UUID(1) }), identity(3, 'unknown'), identity(4), identity(5), identity(6)],
    events: [
      event('exact60', UUID(1), 60), event('exact30', UUID(2), 30),
      event('exact15', UUID(3), 15), event('exactNow', UUID(4), 0),
      event('tooOld', UUID(5), 60, { occurredAt: ago(60, -1) }),
      event('future', UUID(6), 0, { occurredAt: ago(0, 1) }),
    ],
  });
  const report = build(input);
  assert.equal(report.asOf, AS_OF);
  assert.deepEqual(report.windows.map(row => ({ minutes: row.minutes, from: row.from, to: row.to })),
    [60, 30, 15].map(minutes => ({ minutes, from: ago(minutes), to: AS_OF })));
  assert.deepEqual([60, 30, 15].map(minutes => window(report, minutes)), [
    { minutes: 60, mothers: 2, daughters: 1, unknown: 1, total: 4 },
    { minutes: 30, mothers: 1, daughters: 1, unknown: 1, total: 3 },
    { minutes: 15, mothers: 1, daughters: 0, unknown: 1, total: 2 },
  ]);
  assert.deepEqual(member(report, UUID(1)).windows, [60]);
  assert.deepEqual(member(report, UUID(2)).windows, [60, 30]);
  assert.deepEqual(member(report, UUID(3)).windows, [60, 30, 15]);
  assert.deepEqual(member(report, UUID(4)).windows, [60, 30, 15]);
  assert.equal(member(report, UUID(5)), undefined);
  assert.equal(member(report, UUID(6)), undefined);
  checkCountsMatchRoster(report);
});

test('one UUID across three sources and two machines is one fleet agent', () => {
  const report = build(fixture({
    identities: [identity(1, 'mother', { aliases: ['Known alias'] })],
    machines: ['machine-a', 'machine-b'],
    events: [
      event('dc', UUID(1).toUpperCase(), 10),
      event('git', UUID(1), 9, { source: 'git', sourceId: 'repository-a' }),
      event('files', UUID(1), 8, { source: 'files', sourceId: 'work-a', machineId: 'machine-b', kind: 'verified_result' }),
      event('alias', null, 7, { actorName: 'Known alias' }),
    ],
  }));
  assert.equal(report.roster.length, 1);
  assert.deepEqual(window(report, 15), { minutes: 15, mothers: 1, daughters: 0, unknown: 0, total: 1 });
  assert.equal(member(report, UUID(1)).lastAction.occurredAt, ago(7));
  assert.equal(report.unknownActivity.counts.unattributed, 0);
  checkCountsMatchRoster(report);
});

test('same names and colliding aliases never silently merge distinct UUIDs', () => {
  const report = build(fixture({
    identities: [
      identity(1, 'mother', { name: 'Same name', aliases: ['Shared alias'] }),
      identity(2, 'daughter', { name: 'Same name', aliases: ['Shared alias'] }),
    ],
    events: [
      event('first', UUID(1), 5), event('second', UUID(2), 5),
      event('ambiguous', null, 4, { actorName: 'Shared alias' }),
      event('unrecorded', null, 3, { actorName: 'Same-name-neighbour' }),
    ],
  }));
  assert.equal(report.roster.length, 2);
  assert.equal(window(report, 15).total, 2);
  assert.ok(member(report, UUID(1)));
  assert.ok(member(report, UUID(2)));
  assert.equal(report.unknownActivity.counts.unattributed, 2);
  checkCountsMatchRoster(report);
});

test('heartbeat, file modification, status poll and unproven actor names are not active agents', () => {
  const report = build(fixture({
    identities: [identity(1), identity(2), identity(3)],
    events: [
      event('heartbeat', UUID(1), 0, { kind: 'heartbeat' }),
      event('mtime', UUID(2), 0, { kind: 'file_indication', source: 'files' }),
      event('poll', UUID(3), 0, { kind: 'status_poll' }),
      event('name-only', null, 0, { actorName: 'Mother-by-name-alone' }),
    ],
  }));
  assert.equal(report.roster.length, 0);
  for (const minutes of [60, 30, 15]) assert.equal(window(report, minutes).total, 0);
  checkCountsMatchRoster(report);
});

test('a failed deliberate action still proves activity without becoming a verified result', () => {
  const report = build(fixture({
    identities: [identity(1, 'unknown')],
    events: [event('attempt', UUID(1), 2, { outcome: 'failed', action: 'Build invocation rejected by an existing owner' })],
  }));
  assert.equal(window(report, 15).unknown, 1);
  assert.equal(member(report, UUID(1)).lastAction.kind, 'agent_action');
  assert.equal(member(report, UUID(1)).lastAction.outcome, 'failed');
  assert.equal(member(report, UUID(1)).lastVerifiedResult, null);
  checkCountsMatchRoster(report);
});

test('the projection is deterministic and leaves a deeply frozen observation unchanged', () => {
  const input = fixture({
    identities: [identity(1), identity(2, 'daughter', { parentId: UUID(1) })],
    events: [event('second', UUID(2), 10), event('first', UUID(1), 20)],
  });
  const original = JSON.stringify(input);
  freeze(input);
  const a = build(input), b = build(input);
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify(input), original);
  checkCountsMatchRoster(a);
});

test('proven daughter type and unknown parentage are separate facts', () => {
  const report = build(fixture({
    identities: [identity(1), identity(2, 'daughter', { parentId: UUID(1) }), identity(3, 'daughter')],
    events: [event('with-parent', UUID(2), 5), event('without-parent', UUID(3), 5)],
  }));
  assert.equal(window(report, 15).daughters, 2);
  assert.equal(member(report, UUID(1)), undefined);
  assert.equal(member(report, UUID(2)).parentId, UUID(1));
  assert.equal(member(report, UUID(2)).parentName, 'Agent 1');
  assert.equal(member(report, UUID(2)).parentage, 'confirmed');
  assert.equal(member(report, UUID(3)).parentId, null);
  assert.equal(member(report, UUID(3)).parentage, 'unknown');
});

test('conflicting type claims remain unknown; conflicting parents stay unresolved', () => {
  const report = build(fixture({
    identities: [
      identity(1), identity(2),
      identity(3, 'mother'), identity(3, 'daughter', { evidenceRef: 'identity:3-conflict' }),
      identity(4, 'daughter', { parentId: UUID(1) }),
      identity(4, 'daughter', { parentId: UUID(2), evidenceRef: 'identity:4-conflict' }),
    ],
    events: [event('type-conflict', UUID(3), 5), event('parent-conflict', UUID(4), 5)],
  }));
  assert.equal(member(report, UUID(3)).sessionType, 'unknown');
  assert.equal(window(report, 15).unknown, 1);
  assert.equal(member(report, UUID(4)).sessionType, 'daughter');
  assert.equal(member(report, UUID(4)).parentId, null);
  assert.equal(member(report, UUID(4)).parentage, 'conflict');
  checkCountsMatchRoster(report);
});

test('an explicit actor UUID with no type evidence is counted once as unknown', () => {
  const report = build(fixture({
    events: [event('observed', UUID(9), 2), event('again', UUID(9), 1)],
  }));
  assert.equal(window(report, 15).unknown, 1);
  assert.equal(member(report, UUID(9)).sessionType, 'unknown');
  assert.equal(member(report, UUID(9)).parentage, 'unknown');
  checkCountsMatchRoster(report);
});

test('invalid clocks and missing evidence never become qualifying actions', () => {
  const report = build(fixture({
    identities: [identity(1), identity(2), identity(3)],
    events: [
      event('local-clock', UUID(1), 0, { occurredAt: '2026-12-07T06:44:00' }),
      event('rollover-clock', UUID(2), 0, { occurredAt: '2026-02-31T06:44:00Z' }),
      event('no-evidence', UUID(3), 0, { evidenceRef: null }),
    ],
  }));
  assert.equal(report.roster.length, 0);
  assert.throws(() => buildAgentCensus(fixture(), { asOf: '2026-12-07T06:45:00' }));
  assert.throws(() => buildAgentCensus(fixture(), { asOf: AS_OF, timezone: 'Not/A_Timezone' }));
});

test('coverage reports exact missing machine/source intervals, independently of observed activity', () => {
  const report = build(fixture({
    machines: ['machine-a', 'machine-b'],
    identities: [identity(1)],
    events: [event('real-action', UUID(1), 5)],
    coverage: [
      { machineId: 'machine-a', source: 'git', from: ago(60), to: ago(30), status: 'complete', evidenceRef: 'git:1' },
      { machineId: 'machine-a', source: 'git', from: ago(20), to: AS_OF, status: 'complete', evidenceRef: 'git:2' },
      { machineId: 'machine-a', source: 'files', from: ago(60), to: AS_OF, status: 'partial', reason: 'OUTPUT_TRUNCATED', evidenceRef: 'files:1' },
      { machineId: 'machine-a', source: 'desktop-commander', from: ago(60), to: AS_OF, status: 'complete', evidenceRef: 'dc:1' },
    ],
  }));
  assert.equal(report.coverage.complete, false);
  assert.equal(report.coverage.observedMinimum, true);
  assert.deepEqual(report.coverage.requiredSources, ['git', 'files', 'desktop-commander']);
  const gitGap = report.coverage.gaps.filter(gap => gap.machineId === 'machine-a' && gap.source === 'git');
  assert.deepEqual(gitGap.map(({ from, to }) => ({ from, to })), [{ from: ago(30, 1), to: ago(20, -1) }]);
  assert.ok(report.coverage.gaps.some(gap => gap.machineId === 'machine-a' && gap.source === 'files' && gap.from === ago(60) && gap.to === AS_OF));
  for (const source of ['git', 'files', 'desktop-commander']) {
    assert.ok(report.coverage.gaps.some(gap => gap.machineId === 'machine-b' && gap.source === source && gap.from === ago(60) && gap.to === AS_OF));
  }
  assert.equal(report.coverage.gaps.some(gap => gap.machineId === 'machine-a' && gap.source === 'desktop-commander'), false);
  assert.equal(window(report, 15).total, 1);
});

test('adjacent proven coverage intervals join without creating a fictitious gap', () => {
  const coverage = ['git', 'files', 'desktop-commander'].flatMap(source => [
    { machineId: 'machine-a', source, from: ago(60), to: ago(30), status: 'complete', evidenceRef: source + ':1' },
    { machineId: 'machine-a', source, from: ago(30), to: AS_OF, status: 'complete', evidenceRef: source + ':2' },
  ]);
  const report = build(fixture({ coverage }));
  assert.equal(report.coverage.complete, true);
  assert.deepEqual(report.coverage.gaps, []);
});

test('Berlin spring transition displays actual offsets and retains elapsed-time windows', () => {
  const asOf = '2026-03-29T01:05:00.000Z';
  const report = build(fixture({
    identities: [identity(1, 'mother', { observedAt: ago(90, 0, asOf) }), identity(2, 'mother', { observedAt: ago(90, 0, asOf) })],
    coverage: [],
    events: [
      event('before-jump', UUID(1), 0, { occurredAt: '2026-03-29T00:55:00.000Z' }),
      event('after-jump', UUID(2), 0, { occurredAt: asOf }),
    ],
  }), { asOf });
  assert.equal(window(report, 15).total, 2);
  assert.match(member(report, UUID(1)).lastAction.localTime, /01:55/);
  assert.match(member(report, UUID(1)).lastAction.localTime, /\+0?1(?::00)?/);
  assert.match(member(report, UUID(2)).lastAction.localTime, /03:05/);
  assert.match(member(report, UUID(2)).lastAction.localTime, /\+0?2(?::00)?/);
  assert.equal(member(report, UUID(1)).lastAction.timeZone, 'Europe/Berlin');
  assert.equal(member(report, UUID(2)).lastAction.occurredAt, asOf);
});

test('Berlin repeated autumn hour is disambiguated by UTC offset', () => {
  const asOf = '2026-10-25T01:20:00.000Z';
  const report = build(fixture({
    identities: [identity(1, 'mother', { observedAt: ago(90, 0, asOf) }), identity(2, 'mother', { observedAt: ago(90, 0, asOf) })],
    coverage: [],
    events: [
      event('first-02', UUID(1), 0, { occurredAt: '2026-10-25T00:45:00.000Z' }),
      event('second-02', UUID(2), 0, { occurredAt: '2026-10-25T01:15:00.000Z' }),
    ],
  }), { asOf });
  assert.deepEqual(member(report, UUID(1)).windows, [60]);
  assert.deepEqual(member(report, UUID(2)).windows, [60, 30, 15]);
  assert.match(member(report, UUID(1)).lastAction.localTime, /02:45/);
  assert.match(member(report, UUID(1)).lastAction.localTime, /\+0?2(?::00)?/);
  assert.match(member(report, UUID(2)).lastAction.localTime, /02:15/);
  assert.match(member(report, UUID(2)).lastAction.localTime, /\+0?1(?::00)?/);
});

test('bounded Unicode pages reconstruct the entire roster and reject a changed snapshot', () => {
  const input = fixture({
    identities: Array.from({ length: 70 }, (_, i) => identity(i + 1, i % 3 === 0 ? 'daughter' : 'mother', { name: 'Verification 🧪 '.repeat(8) + i })),
    events: Array.from({ length: 70 }, (_, i) => event('large-' + i, UUID(i + 1), i % 45, { action: 'Verified result 🧪 '.repeat(10) })),
  });
  const report = build(input);
  const summary = censusSummary(report);
  assert.ok(Buffer.byteLength(JSON.stringify(summary) + '\n') <= 2048);
  assert.match(report.snapshot, /^[a-f0-9]{64}$/);
  let page = censusPage(report, { section: 'roster', limitBytes: 128 });
  const first = page, chunks = [];
  let pages = 0;
  while (true) {
    assert.ok(Buffer.byteLength(JSON.stringify(page) + '\n') <= 2048);
    assert.equal(page.reportSnapshot, report.snapshot);
    assert.equal(page.asOf, AS_OF);
    assert.equal(page.section, 'roster');
    assert.equal(page.chunk.includes('\uFFFD'), false);
    chunks.push(page.chunk);
    if (page.nextOffset === null) break;
    assert.ok(page.nextOffset > page.offset);
    assert.ok(++pages < 10000, 'page traversal must make finite progress');
    page = censusPage(report, { section: 'roster', offset: page.nextOffset, snapshot: page.snapshot, limitBytes: 128 });
  }
  const whole = chunks.join('');
  assert.doesNotThrow(() => JSON.parse(whole));
  assert.ok(whole.includes(JSON.stringify(report.roster)), 'every full roster row must be retained');
  const changed = structuredClone(input);
  changed.events.push(event('new', UUID(71), 0));
  const other = build(changed);
  assert.notEqual(other.snapshot, report.snapshot);
  assert.throws(() => censusPage(other, { section: 'roster', offset: first.nextOffset, snapshot: first.snapshot, limitBytes: 128 }));
  assert.throws(() => censusPage(report, { section: 'roster', offset: first.nextOffset, limitBytes: 128 }));
  checkCountsMatchRoster(report);
});

function roleProjection({ holder = 1, noWork = false, expired = false, observedAt = ago(1), evidenceRef = 'roles:observed' } = {}) {
  const tasks = noWork ? [] : [{
    id: 'task-a', role: 'development', state: 'in_progress',
    assignment: holder === null ? null : {
      id: 'assignment-' + holder, expiresAt: expired ? ago(2) : ago(-60),
      holder: { sessionUuid: UUID(holder), name: 'Agent ' + holder },
    },
  }];
  return {
    ...summarizeRoles(tasks, [{ id: 'development', title: 'Development', criticality: 'critical' }], { now: Date.parse(AS_OF) })[0],
    observedAt, evidenceRef,
  };
}

test('fresh open critical work needs pickup while a fresh empty role stays closed', () => {
  const vacant = build(fixture({ roles: [roleProjection({ holder: null })] }));
  assert.equal(vacant.roles[0].criticality, 'critical');
  assert.equal(vacant.roles[0].pickupRequired, true);
  assert.equal(vacant.roles[0].pickupState, 'required');
  assert.equal(vacant.roster.length, 0);
  const closed = build(fixture({ roles: [roleProjection({ noWork: true })] }));
  assert.equal(closed.roles[0].pickupRequired, false);
  assert.equal(closed.roles[0].pickupState, 'closed-no-work');
});

test('other-task activity and a different actor cannot impersonate the current role holder', () => {
  const report = build(fixture({
    identities: [identity(1), identity(2)],
    roles: [roleProjection()],
    events: [
      event('holder-other-task', UUID(1), 2, { task: 'different-task' }),
      event('different-actor', UUID(2), 1),
    ],
  }));
  const role = report.roles[0];
  assert.deepEqual(role.holders.map(holder => holder.sessionUuid), [UUID(1)]);
  assert.equal(role.holders[0].activityStatus, 'unknown');
  assert.equal(role.pickupRequired, null);
  assert.equal(role.pickupState, 'verify-holder');
});

test('the latest evidenced role projection preserves a transfer despite former-holder activity', () => {
  const report = build(fixture({
    identities: [identity(1), identity(2)],
    roles: [
      roleProjection({ holder: 1, observedAt: ago(5), evidenceRef: 'role:before-transfer' }),
      roleProjection({ holder: 2, observedAt: ago(1), evidenceRef: 'role:after-transfer' }),
    ],
    events: [
      event('new-holder', UUID(2), 0.5),
      event('former-holder', UUID(1), 0),
    ],
  }));
  assert.equal(report.roles.length, 1);
  assert.deepEqual(report.roles[0].holders.map(holder => holder.sessionUuid), [UUID(2)]);
  assert.equal(report.roles[0].holders[0].activityStatus, 'recent-action-observed');
  assert.equal(report.roles[0].pickupRequired, null);
  assert.equal(report.roles[0].pickupState, 'verify-holder');
});

test('expired or stale role observations require review rather than invented vacancy', () => {
  const expired = build(fixture({ roles: [roleProjection({ expired: true })] }));
  assert.equal(expired.roles[0].expiredAssignments, 1);
  assert.equal(expired.roles[0].pickupRequired, null);
  assert.equal(expired.roles[0].pickupState, 'review-expired');
  const stale = build(fixture({ roles: [roleProjection({ holder: null, observedAt: ago(40) })] }));
  assert.equal(stale.roles[0].assignmentFresh, false);
  assert.equal(stale.roles[0].pickupRequired, null);
});

test('sparse top-level evidence arrays fail explicitly instead of hiding missing observations', () => {
  for (const field of ['machines', 'identities', 'events', 'coverage', 'roles']) {
    const input = fixture({
      identities: [identity(1)],
      events: [event('valid', UUID(1), 5)],
      roles: [roleProjection()],
    });
    input[field].length += 1;
    assert.throws(() => build(input), { code: 'CENSUS_INPUT_INVALID' }, field + ' must not contain a silent hole');
  }
});

test('role activity proves the current assignment only with matching assignment evidence', () => {
  for (const [label, eventAssignmentId, expected] of [
    ['unbound', undefined, 'unknown'],
    ['previous-assignment', 'assignment-old', 'unknown'],
    ['current-assignment', 'assignment-current', 'confirmed'],
  ]) {
    const role = roleProjection({ holder: 1 });
    role.holders[0].assignmentId = 'assignment-current';
    const report = build(fixture({
      identities: [identity(1)],
      roles: [role],
      events: [event(label, UUID(1), 0, {
        ...(eventAssignmentId === undefined ? {} : { assignmentId: eventAssignmentId }),
      })],
    }));
    const result = report.roles[0];
    assert.equal(result.holders[0].activityStatus, 'recent-action-observed', label);
    assert.equal(result.holders[0].assignmentActivityStatus, expected, label);
    assert.equal(result.pickupState, expected === 'confirmed' ? 'covered' : 'verify-holder', label);
    assert.equal(result.pickupRequired, expected === 'confirmed' ? false : null, label);
  }
});
