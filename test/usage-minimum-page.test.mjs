import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAgentCensus, censusPage } from '../src/agent-census.mjs';
import { boundedUsagePage } from '../src/usage-service.mjs';

const AS_OF = '2026-12-07T06:45:00.000Z';
const ACTOR = 'a1b2c3d4-e5f6-4789-8abc-000000000001';
const chunkBytes = page => Buffer.byteLength(page.chunk, 'utf8');

function reconstruct(readPage, limitBytes) {
  const chunks = [];
  let offset = 0, snapshot = null, totalBytes = null, firstPageBytes = null;
  for (let pages = 1; pages <= 1000; pages++) {
    const page = readPage({ offset, snapshot });
    assert.equal(page.ok, true);
    assert.equal(page.format, 'json');
    assert.equal(page.offset, offset);
    assert.match(page.snapshot, /^[a-f0-9]{64}$/);
    if (snapshot === null) snapshot = page.snapshot;
    assert.equal(page.snapshot, snapshot);
    assert.ok(Number.isSafeInteger(page.totalBytes) && page.totalBytes >= 0);
    if (totalBytes === null) totalBytes = page.totalBytes;
    assert.equal(page.totalBytes, totalBytes);
    assert.equal(page.chunk.includes('\uFFFD'), false);
    const bytes = Buffer.from(page.chunk, 'utf8');
    assert.ok(bytes.length <= limitBytes, 'a returned chunk respects the requested byte ceiling');
    assert.ok(offset === totalBytes || bytes.length > 0, 'a non-EOF page makes progress');
    assert.ok(Buffer.byteLength(JSON.stringify(page) + '\n', 'utf8') <= 2048);
    if (firstPageBytes === null) firstPageBytes = bytes.length;
    chunks.push(bytes);
    const end = offset + bytes.length;
    if (page.nextOffset === null) {
      assert.equal(end, totalBytes);
      const whole = Buffer.concat(chunks);
      assert.equal(whole.length, totalBytes);
      const eof = readPage({ offset: totalBytes, snapshot });
      assert.equal(eof.offset, totalBytes);
      assert.equal(eof.totalBytes, totalBytes);
      assert.equal(eof.snapshot, snapshot);
      assert.equal(eof.chunk, '');
      assert.equal(eof.nextOffset, null);
      return { whole, pages, totalBytes, firstPageBytes, snapshot };
    }
    assert.equal(page.nextOffset, end, 'the next cursor counts the bytes actually returned');
    assert.ok(page.nextOffset > offset && page.nextOffset < totalBytes);
    offset = page.nextOffset;
  }
  assert.fail('bounded page traversal must finish');
}

test('census minimum page budgets reconstruct ASCII and preserve the 112-byte control', t => {
  const input = {
    schema: 'shift.agent-evidence.v1', projectId: 'minimum-page', machines: ['machine-a'],
    identities: [{
      id: ACTOR, name: 'Worker', aliases: [], sessionType: 'mother', parentId: null,
      evidenceRef: 'identity:1', observedAt: '2026-12-07T06:00:00.000Z',
    }],
    events: [{
      id: 'ascii-event', source: 'desktop-commander', sourceId: 'history-a', machineId: 'machine-a',
      occurredAt: '2026-12-07T06:35:00.000Z', actorId: ACTOR, actorName: null, kind: 'agent_action',
      action: 'A'.repeat(1400), role: 'development', task: 'task-a', evidenceRef: 'event:ascii-event',
    }],
    coverage: ['git', 'files', 'desktop-commander'].map(source => ({
      machineId: 'machine-a', source, from: '2026-12-07T05:45:00.000Z', to: AS_OF,
      status: 'complete', reason: null, evidenceRef: 'coverage:' + source,
    })),
    roles: [],
  };
  const inputBefore = JSON.stringify(input);
  const report = buildAgentCensus(input, { asOf: AS_OF, timezone: 'UTC' });
  const reportBefore = JSON.stringify(report);
  assert.equal(report.roster.length, 1);
  const results = [];
  for (const limitBytes of [64, 111, 112]) {
    const result = reconstruct(options => {
      const page = censusPage(report, { section: 'roster', limitBytes, ...options });
      assert.equal(page.reportSnapshot, report.snapshot);
      assert.equal(page.asOf, AS_OF);
      assert.equal(page.section, 'roster');
      assert.equal(page.offsetUnit, 'UTF-8-bytes');
      return page;
    }, limitBytes);
    assert.ok(result.totalBytes > 900, 'the fixture requires more than a short terminal page');
    assert.match(result.whole.toString('utf8'), /^[\x00-\x7f]*$/);
    const section = JSON.parse(result.whole.toString('utf8'));
    assert.equal(section.schema, 'shift.agent-census-section.v1');
    assert.equal(section.projectId, report.projectId);
    assert.equal(section.asOf, AS_OF);
    assert.equal(section.reportSnapshot, report.snapshot);
    assert.equal(section.section, 'roster');
    assert.deepEqual(section.roster, report.roster);
    results.push({ limitBytes, ...result });
  }
  for (const result of results.slice(1)) {
    assert.deepEqual(result.whole, results[0].whole);
    assert.equal(result.snapshot, results[0].snapshot);
  }
  assert.equal(results.find(result => result.limitBytes === 112).firstPageBytes, 112);
  assert.equal(JSON.stringify(input), inputBefore);
  assert.equal(JSON.stringify(report), reportBefore);
  t.diagnostic(JSON.stringify({
    kind: 'usage-minimum-page-ascii',
    results: results.map(({ limitBytes, pages, totalBytes, firstPageBytes }) =>
      ({ limitBytes, pages, totalBytes, firstPageBytes })),
  }));
});

test('minimum bounded pages preserve Unicode progress and snapshot and fit refusals', t => {
  const report = { text: 'a'.repeat(54) + '\u{1F600}Ø"\\'.repeat(160) };
  const original = JSON.stringify(report);
  const expected = Buffer.from(original + '\n', 'utf8');
  const scalarStart = Buffer.byteLength('{"text":"' + 'a'.repeat(54), 'utf8');
  assert.equal(scalarStart, 63);
  assert.equal(expected[scalarStart], 0xf0);
  const fitsMinimum = page => chunkBytes(page) <= 64;
  const result = reconstruct(options => boundedUsagePage(report, options, {
    fits: fitsMinimum,
  }), 64);
  assert.equal(result.firstPageBytes, scalarStart, 'the first page ends before the split emoji');
  assert.ok(result.pages > 1);
  assert.deepEqual(result.whole, expected);
  assert.deepEqual(JSON.parse(result.whole.toString('utf8')), report);
  const first = boundedUsagePage(report, {}, { fits: fitsMinimum });
  assert.ok(first.nextOffset > 0);
  const snapshotError = {
    code: 'USAGE_SNAPSHOT_MISMATCH',
    message: 'The report changed; restart from offset zero.',
  };
  assert.throws(() => boundedUsagePage({ text: report.text + 'changed' }, {
    offset: first.nextOffset, snapshot: first.snapshot,
  }, { fits: fitsMinimum }), snapshotError);
  assert.throws(() => boundedUsagePage(report, {
    offset: first.nextOffset,
  }, { fits: fitsMinimum }), snapshotError);
  let rejectedCandidates = 0;
  assert.throws(() => boundedUsagePage(report, {}, {
    fits: () => {
      assert.ok(++rejectedCandidates <= 16, 'a rejecting predicate must not create an endless minimum-page retry');
      return false;
    },
  }), {
    code: 'USAGE_OUTPUT_TOO_LARGE',
    message: 'A report page cannot fit the output budget.',
  });
  assert.ok(rejectedCandidates > 0);
  assert.equal(JSON.stringify(report), original);
  t.diagnostic(JSON.stringify({
    kind: 'usage-minimum-page-unicode',
    pages: result.pages, totalBytes: result.totalBytes, firstPageBytes: result.firstPageBytes,
    rejectedCandidates,
  }));
});
