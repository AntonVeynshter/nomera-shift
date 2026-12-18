import test from 'node:test';
import assert from 'node:assert/strict';
import { METRIC_KEYS } from '../src/usage-normalize.mjs';
import { summarizeUsage, usageSummaryCsv, usageReportPage } from '../src/usage-report.mjs';

const originalColumns = ['kind', 'projectId', 'groupBy', 'group', 'metric', 'unit', 'measured', 'estimated',
  'unknownRecords', 'records', 'coverageComplete', 'coverageReasons', 'scope'];
const totals = n => Object.fromEntries(METRIC_KEYS.map(key => [key, {
  measured: key === 'inputTokens' ? String(n) : null, estimated: null,
  unknownRecords: key === 'inputTokens' ? 0 : n,
}]));
function summary(groups = [{ key: 'all', records: 1 }, { key: '(unknown)', records: 2 }, { key: null, records: 3 }]) {
  const count = groups.reduce((sum, group) => sum + group.records, 0);
  return { schemaVersion: 1, projectId: 'csv-groups-fixture', groupBy: 'role',
    records: count, totals: totals(count), groups: groups.map(group => ({ ...group, totals: totals(group.records) })),
    coverage: { complete: false, reasons: ['TOKEN_COVERAGE_INCOMPLETE'] },
    scope: 'Synthetic observed records',
    cost: { apiEquivalent: [], unpricedRecords: count, actual: { amount: null, currency: null } } };
}
// Independent RFC-style decoder: embedded commas/newlines and doubled quotes
// must survive, so splitting lines or commas is insufficient for this regression.
function decode(csv) {
  const rows = []; let row = [], cell = '', quoted = false;
  for (let i = 0; i < csv.length; i++) {
    const char = csv[i];
    if (char === '"') {
      if (quoted && csv[i + 1] === '"') { cell += '"'; i++; }
      else quoted = !quoted;
    } else if (char === ',' && !quoted) { row.push(cell); cell = ''; }
    else if (char === '\r' && csv[i + 1] === '\n' && !quoted) {
      row.push(cell); rows.push(row); row = []; cell = ''; i++;
    } else cell += char;
  }
  assert.equal(quoted, false);
  assert.deepEqual(row, []);
  assert.equal(cell, '');
  const [header, ...values] = rows;
  for (const fields of values) assert.equal(fields.length, header.length);
  return { header, values, rows: values.map(fields => Object.fromEntries(header.map((key, index) => [key, fields[index]]))) };
}

test('CSV literal role all is a value group while the overall total is structurally aggregate', () => {
  const parsed = decode(usageSummaryCsv(summary()));
  const inputRows = parsed.rows.filter(row => row.kind === 'usage' && row.metric === 'inputTokens');
  const actualRole = inputRows.filter(row => row.group === 'all' && row.groupBy === 'role');
  assert.equal(actualRole.length, 1, 'Literal native role all must not be encoded as the overall aggregate');
  assert.equal(actualRole[0].groupKind, 'value');
  assert.equal(actualRole[0].measured, '1');
  const aggregate = inputRows.filter(row => row.groupKind === 'aggregate');
  assert.equal(aggregate.length, 1);
  assert.equal(aggregate[0].group, 'all');
  assert.equal(aggregate[0].groupBy, '');
  assert.equal(aggregate[0].measured, '6');
  assert.deepEqual(parsed.header.slice(0, 13), originalColumns);
  assert.deepEqual(parsed.header.slice(13), ['groupKind', 'omittedGroups']);
});

test('CSV literal unknown label stays distinct from a missing role without changing display names', () => {
  const parsed = decode(usageSummaryCsv(summary()));
  const rows = parsed.rows.filter(row => row.kind === 'usage' && row.metric === 'inputTokens' && row.group === '(unknown)');
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(row => row.groupKind).sort(), ['unknown', 'value']);
  assert.equal(rows.find(row => row.groupKind === 'value').measured, '2');
  assert.equal(rows.find(row => row.groupKind === 'unknown').measured, '3');
  assert.ok(rows.every(row => row.groupBy === 'role'));
});

test('appended group classification preserves CSV escaping, Unicode and existing formula neutralization', () => {
  const names = ['Role,"QA"\nverification', '=1+1', '+cmd', '-value', '@value'];
  const parsed = decode(usageSummaryCsv(summary(names.map(key => ({ key, records: 1 })))));
  const values = parsed.rows.filter(row => row.kind === 'usage' && row.metric === 'inputTokens' && row.groupBy === 'role');
  assert.equal(values.length, names.length);
  assert.equal(values[0].group, names[0]);
  for (let i = 1; i < values.length; i++) assert.equal(values[i].group, "'" + names[i]);
  assert.ok(values.every(row => row.groupKind === 'value'));
  assert.ok(parsed.rows.every(row => ['aggregate', 'value', 'unknown'].includes(row.groupKind)));
});

test('cost rows and an ungrouped report use aggregate classification with the original first thirteen fields', () => {
  const report = summary([]);
  report.groupBy = null;
  report.cost.apiEquivalent.push({ currency: 'USD', amount: '0.125', records: 0 });
  const parsed = decode(usageSummaryCsv(report));
  assert.deepEqual(parsed.header.slice(0, 13), originalColumns);
  assert.ok(parsed.rows.every(row => row.groupKind === 'aggregate'));
  const costs = parsed.rows.filter(row => row.kind === 'cost');
  assert.equal(costs.length, 2);
  assert.ok(costs.every(row => row.group === 'all' && row.groupBy === ''));
  assert.equal(costs.find(row => row.metric === 'apiEquivalent').estimated, '0.125');
  assert.equal(costs.find(row => row.metric === 'actualAttributed').measured, '');
});

function groupedSummary({ names = ['alpha', 'beta', 'gamma'], groupBy = 'role', maxGroups = 1 } = {}) {
  const metric = value => ({ value: String(value), quality: 'measured' });
  const records = names.map((role, index) => ({
    id: 'row-' + index, provider: 'openai', model: 'synthetic', role,
    taskId: 'csv-task', timestamp: '2026-12-06T10:00:00Z', granularity: 'request',
    metrics: { inputTokens: metric(index + 1), outputTokens: metric(0) },
  }));
  return summarizeUsage({ projectId: 'csv-omission-🚀', initialized: true, records,
    coverage: { complete: true, reasons: [] }, sources: [], nextOffset: null },
  { groupBy, maxGroups });
}

test('CSV discloses omitted groups without changing the complete selected aggregate', () => {
  const report = groupedSummary();
  report.cost.apiEquivalent.push({ currency: 'USD', amount: '0.125', records: 3 });
  const original = structuredClone(report);
  const parsed = decode(usageSummaryCsv(report));
  assert.equal(report.records, 3);
  assert.equal(report.groups.length, 1);
  assert.equal(report.omittedGroups, 2);
  assert.equal(report.coverage.complete, true);
  assert.deepEqual(parsed.header.slice(0, 14), [...originalColumns, 'groupKind']);
  assert.equal(parsed.header[14], 'omittedGroups');
  assert.ok(parsed.rows.every(row => row.omittedGroups === '2' && row.coverageComplete === 'true'));
  const input = parsed.rows.filter(row => row.kind === 'usage' && row.metric === 'inputTokens');
  assert.equal(input.find(row => row.groupKind === 'aggregate').measured, '6');
  assert.equal(input.find(row => row.groupKind === 'value').measured, '1');
  assert.equal(parsed.rows.filter(row => row.kind === 'cost').length, 2);
  assert.deepEqual(report, original, 'CSV serialization must not change the report or its coverage.');
});

test('CSV explicitly reports zero omissions for complete, empty and ungrouped reports', () => {
  for (const options of [{ maxGroups: 3 }, { names: [] }, { groupBy: null }]) {
    const report = groupedSummary(options);
    assert.equal(report.omittedGroups, 0);
    assert.ok(decode(usageSummaryCsv(report)).rows.every(row => row.omittedGroups === '0'));
  }
});

test('CSV keeps undeclared legacy omission metadata unknown rather than inventing zero', () => {
  const report = summary();
  assert.equal(Object.hasOwn(report, 'omittedGroups'), false);
  assert.ok(decode(usageSummaryCsv(report)).rows.every(row => row.omittedGroups === ''));
  report.omittedGroups = 0;
  assert.ok(decode(usageSummaryCsv(report)).rows.every(row => row.omittedGroups === '0'));
});

test('CSV page reconstruction preserves omission metadata and UTF-8 under the existing byte limit', () => {
  const report = groupedSummary({ names: ['Role🚀', 'Ł'] });
  const expected = usageSummaryCsv(report);
  let offset = 0, snapshot = null, reconstructed = '';
  do {
    const page = usageReportPage(report, { format: 'csv', offset, snapshot, limitBytes: 97 });
    assert.ok(Buffer.byteLength(page.chunk, 'utf8') <= 97);
    assert.equal(page.totalBytes, Buffer.byteLength(expected, 'utf8'));
    if (snapshot !== null) assert.equal(page.snapshot, snapshot);
    reconstructed += page.chunk;
    snapshot = page.snapshot;
    offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(reconstructed, expected);
  const parsed = decode(reconstructed);
  assert.ok(parsed.rows.every(row => row.omittedGroups === '1'));
  assert.equal(parsed.rows.find(row => row.kind === 'usage' && row.groupKind === 'value').group, report.groups[0].key);
});
