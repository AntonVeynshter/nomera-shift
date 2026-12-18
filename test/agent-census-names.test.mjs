import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAgentCensus, censusPage, censusSummary } from '../src/agent-census.mjs';
import { runAgentCensusCLI } from '../src/agent-census-cli.mjs';

const AS_OF = '2026-12-07T07:45:00.000Z';
const PROJECT = 'names-contract-fixture';
const uuid = n => 'c0decafe-0000-4000-8000-' + String(n).padStart(12, '0');
const ago = minutes => new Date(Date.parse(AS_OF) - minutes * 60_000).toISOString();
const identity = (n, sessionType = 'mother', extra = {}) => ({
  id: uuid(n), name: 'Reviewer 🧪 ' + n, aliases: ['alias-' + n], sessionType,
  parentId: null, observedAt: ago(90), evidenceRef: 'registration:' + n, ...extra,
});
const action = (id, actorId, minutes, extra = {}) => ({
  id, source: 'desktop-commander', sourceId: 'history-fixture', machineId: 'machine-a',
  occurredAt: ago(minutes), actorId, actorName: null, kind: 'agent_action',
  action: 'Original artifact checked 🧪', role: 'review', task: 'review-task',
  evidenceRef: 'history:' + id, ...extra,
});
function observation(identities, events) {
  return {
    schema: 'shift.agent-evidence.v1', projectId: PROJECT, asOf: AS_OF, timezone: 'Europe/Berlin',
    machines: ['machine-a', 'machine-b'], identities, events, roles: [],
    coverage: ['machine-a', 'machine-b'].flatMap(machineId =>
      ['git', 'files', 'desktop-commander'].map(source => ({
        machineId, source, from: ago(60), to: AS_OF, status: 'complete',
        evidenceRef: 'coverage:' + machineId + ':' + source,
      }))),
  };
}
const build = input => buildAgentCensus(input, { asOf: AS_OF, timezone: 'Europe/Berlin' });
function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
function readSection(report, section, limitBytes = 900) {
  let offset = 0, snapshot = null;
  const pages = [], chunks = [];
  while (true) {
    const page = censusPage(report, { section, offset, snapshot, limitBytes });
    assert.equal(page.section, section);
    assert.equal(page.asOf, AS_OF);
    assert.equal(page.reportSnapshot, report.snapshot);
    assert.equal(page.offsetUnit, 'UTF-8-bytes');
    assert.equal(page.offset, offset);
    assert.ok(Buffer.byteLength(JSON.stringify(page) + '\n') <= 2048);
    const chunkBytes = Buffer.byteLength(page.chunk, 'utf8');
    assert.ok(chunkBytes > 0 && chunkBytes <= limitBytes);
    assert.equal(Buffer.from(page.chunk, 'utf8').toString('utf8'), page.chunk, 'UTF-8 scalar values survive each page');
    assert.equal(page.chunk.includes('\uFFFD'), false);
    if (snapshot === null) snapshot = page.snapshot;
    else assert.equal(page.snapshot, snapshot, 'one section snapshot across all pages');
    pages.push(page); chunks.push(page.chunk);
    if (page.nextOffset === null) break;
    assert.equal(page.nextOffset, offset + chunkBytes, 'continuation offsets count bytes');
    offset = page.nextOffset;
    assert.ok(pages.length < 5000, 'bounded traversal must finish');
  }
  const text = chunks.join('');
  return { document: JSON.parse(text), text, bytes: Buffer.byteLength(text, 'utf8'), pages, snapshot };
}
function semanticFixture() {
  return observation([
    identity(1, 'mother', { name: 'North 🧭' }),
    identity(2, 'daughter', { name: 'Child of Ray', parentId: uuid(1) }),
    identity(3, 'daughter', { name: 'Child with no confirmed parent' }),
    identity(4, 'unknown', { name: 'Unknown type' }),
  ], [
    action('verified', uuid(1), 10, { kind: 'verified_result', source: 'git',
      action: 'Result verification finished', evidenceRef: 'result:verified', outcome: 'passed' }),
    action('latest', uuid(1), 2, { machineId: 'machine-b', action: 'Next task examined 👩🏽‍💻' }),
    action('daughter', uuid(2), 20),
    action('unknown-parent', uuid(3), 40),
    action('unknown-type', uuid(4), 1),
  ]);
}

test('names retains every roster fact and unknown lineage while linking to full evidence', () => {
  const report = build(semanticFixture());
  const original = JSON.stringify(report);
  const rosterBefore = readSection(report, 'roster');
  freeze(report);
  const names = readSection(report, 'names');
  assert.equal(names.document.schema, 'shift.agent-census-section.v1');
  assert.equal(names.document.timezone, 'Europe/Berlin');
  assert.equal(names.document.asOf, AS_OF);
  assert.equal(names.document.reportSnapshot, rosterBefore.document.reportSnapshot);
  assert.equal(names.document.fullEvidenceSection, 'roster');
  assert.ok(censusSummary(report).pages.sections.includes('names'));
  assert.equal(names.document.names.length, 4);
  const omitted = new Set(['aliases', 'identityEvidence', 'evidence']);
  const required = ['id', 'name', 'sessionType', 'parentId', 'parentName', 'parentage',
    'machines', 'roles', 'tasks', 'lastAction', 'lastVerifiedResult', 'windows'];
  for (const full of report.roster) {
    const compact = names.document.names.find(row => row.id === full.id);
    assert.ok(compact, 'every agent has a named row');
    for (const key of required) assert.ok(Object.hasOwn(compact, key), 'required field ' + key);
    assert.deepEqual(Object.keys(compact).sort(),
      [...Object.keys(full).filter(key => !omitted.has(key)), 'evidenceCount'].sort());
    for (const [key, value] of Object.entries(full)) {
      if (!omitted.has(key)) assert.deepEqual(compact[key], value, 'unchanged roster fact ' + key);
    }
    for (const key of omitted) assert.equal(Object.hasOwn(compact, key), false);
    assert.equal(compact.evidenceCount, full.evidence.length);
  }
  const named = n => names.document.names.find(row => row.id === uuid(n));
  assert.equal(named(2).parentage, 'confirmed');
  assert.equal(named(2).parentId, uuid(1));
  assert.equal(named(2).parentName, 'North 🧭');
  assert.equal(named(3).sessionType, 'daughter');
  assert.equal(named(3).parentage, 'unknown');
  assert.equal(named(3).parentId, null);
  assert.equal(named(3).parentName, null);
  assert.equal(named(4).sessionType, 'unknown');
  assert.deepEqual([1, 2, 3, 4].map(n => named(n).windows),
    [[60, 30, 15], [60, 30], [60], [60, 30, 15]]);
  assert.equal(named(1).lastAction.occurredAt, ago(2));
  assert.equal(named(1).lastAction.evidenceRef, 'history:latest');
  assert.match(named(1).lastAction.localTime, /08:43/);
  assert.equal(named(1).lastVerifiedResult.occurredAt, ago(10));
  assert.equal(named(1).lastVerifiedResult.evidenceRef, 'result:verified');
  assert.equal(named(1).lastVerifiedResult.kind, 'verified_result');
  for (const window of report.windows) {
    assert.equal(names.document.names.filter(row => row.windows.includes(window.minutes)).length, window.total);
  }
  const fullMother = report.roster.find(row => row.id === uuid(1));
  assert.ok(fullMother.aliases.length && fullMother.identityEvidence.length && fullMother.evidence.length === 2);
  assert.deepEqual(rosterBefore.document.roster, report.roster);
  assert.equal(readSection(report, 'roster').text, rosterBefore.text);
  assert.equal(JSON.stringify(report), original, 'rendering names does not alter the full report');
});

test('names UTF-8 byte pages keep snapshots and reject cross-section or stale continuation', () => {
  const input = semanticFixture();
  input.identities[0].name = 'North 🧭 café e\u0301 ＮＹ '.repeat(5);
  input.events[1].action = 'Verification 👩🏽‍💻 — result 🧪 '.repeat(12);
  const report = build(input);
  const names = readSection(report, 'names', 128);
  assert.ok(names.pages.length > 3);
  const fullMother = report.roster.find(row => row.id === uuid(1));
  const namedMother = names.document.names.find(row => row.id === uuid(1));
  assert.match(fullMother.name, /🧭.*ＮＹ/u, 'fixture retains multibyte roster text');
  assert.equal(namedMother.name, fullMother.name);
  assert.equal(namedMother.lastAction.action, fullMother.lastAction.action);
  const first = names.pages[0];
  const roster = readSection(report, 'roster', 900);
  assert.equal(names.document.reportSnapshot, roster.document.reportSnapshot);
  assert.notEqual(names.snapshot, roster.snapshot, 'section snapshots are not interchangeable');
  assert.throws(() => censusPage(report, { section: 'names', offset: first.nextOffset, limitBytes: 128 }));
  assert.throws(() => censusPage(report, { section: 'roster', offset: first.nextOffset, snapshot: first.snapshot, limitBytes: 128 }));
  const changedInput = structuredClone(input);
  changedInput.identities[0].aliases.push('Another confirmed name');
  const changedReport = build(changedInput);
  assert.notEqual(changedReport.snapshot, report.snapshot);
  assert.deepEqual(readSection(changedReport, 'names', 900).document.names, names.document.names,
    'an evidence-only alias change need not change displayed row facts');
  assert.throws(() => censusPage(changedReport, {
    section: 'names', offset: first.nextOffset, snapshot: first.snapshot, limitBytes: 128,
  }), 'the full-report binding still rejects continuation across the changed observation');
});

test('twenty agents with twenty actions have a materially smaller names document', t => {
  const identities = Array.from({ length: 20 }, (_, i) => identity(i + 1, i % 2 ? 'daughter' : 'mother',
    i % 2 ? { parentId: uuid(1) } : {}));
  const events = identities.flatMap((agent, index) => Array.from({ length: 20 }, (_, step) =>
    action('review-' + index + '-' + step, agent.id, 59 - step * 3, {
      source: ['git', 'files', 'desktop-commander'][step % 3],
      sourceId: 'source-' + step % 3,
      machineId: step % 2 ? 'machine-b' : 'machine-a',
      role: 'review-' + index % 4, task: 'task-' + index,
      action: 'Verified step ' + step + ' for task ' + index + ': original result and reference both verified 🧪.',
      kind: step === 17 ? 'verified_result' : 'agent_action',
      evidenceRef: 'evidence:source-' + step % 3 + '#agent-' + index + '/event-' + step,
    })));
  const report = build(observation(identities, events));
  assert.equal(report.roster.length, 20);
  assert.ok(report.roster.every(row => row.evidence.length === 20), 'all four hundred actions are retained');
  const names = readSection(report, 'names', 900);
  const roster = readSection(report, 'roster', 900);
  assert.equal(names.document.names.length, 20);
  assert.ok(names.document.names.every(row => row.evidenceCount === 20));
  assert.ok(names.bytes < roster.bytes * 0.4,
    'names must be below40% of full serialized roster: ' + names.bytes + '/' + roster.bytes);
  t.diagnostic('names=' + names.bytes + 'B/' + names.pages.length + 'pages; roster=' +
    roster.bytes + 'B/' + roster.pages.length + 'pages; ratio=' + (names.bytes / roster.bytes).toFixed(4));
});

test('stdin CLI exposes names and its continuation without opening a profile or source grant', async () => {
  const input = semanticFixture();
  const report = build(input);
  let reads = 0;
  const dependencies = {
    readInput: async () => { reads++; return Buffer.from(JSON.stringify(input), 'utf8'); },
    loadProfile: () => assert.fail('supplied input must not open a profile'),
    readSource: () => assert.fail('supplied input must not request source access'),
  };
  const page = async extra => {
    const result = await runAgentCensusCLI({ positional: ['agents', 'page'], flags: {
      input: '-', 'project-id': PROJECT, 'as-of': AS_OF, section: 'names', 'limit-bytes': '128', ...extra,
    } }, dependencies);
    assert.equal(result.exitCode, 0, result.output);
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
    return JSON.parse(result.output);
  };
  const first = await page({});
  assert.deepEqual(first, censusPage(report, { section: 'names', limitBytes: 128 }));
  assert.notEqual(first.nextOffset, null);
  const second = await page({ offset: String(first.nextOffset), snapshot: first.snapshot });
  assert.deepEqual(second, censusPage(report, {
    section: 'names', offset: first.nextOffset, snapshot: first.snapshot, limitBytes: 128,
  }));
  assert.equal(second.reportSnapshot, report.snapshot);
  assert.equal(second.snapshot, first.snapshot);
  assert.equal(reads, 2);
});
