import test from 'node:test';
import assert from 'node:assert/strict';
import { formatBounded } from '../src/format.mjs';

const detailRef = 'details:11111111-1111-4111-8111-111111111111';
const events = Array.from({ length: 6 }, (_, index) => ({
  seq: index + 1,
  action: 'record-observation',
  taskId: 'retained-operation-' + (index + 1),
  details: { note: 'Saved observation ＡＢＣ '.repeat(120) },
}));

for (const maxBytes of [1024, 2048]) {
  test('short history pages retain continuation through the terminal page at ' + maxBytes + ' bytes', () => {
    let afterSeq = 0;
    const cursors = [], retained = [];
    for (let pageNumber = 0; pageNumber < 3; pageNumber += 1) {
      const items = events.filter(event => event.seq > afterSeq).slice(0, 2);
      const page = { ok: true, kind: 'history', count: items.length, items,
        nextSeq: items.at(-1).seq, hasMore: items.at(-1).seq < events.at(-1).seq };
      const before = structuredClone(page);
      const encoded = formatBounded(page, { maxBytes, writeDetail: value => {
        retained.push(structuredClone(value));
        return detailRef;
      } });
      const brief = JSON.parse(encoded);
      assert.ok(Buffer.byteLength(encoded) <= maxBytes);
      assert.equal(brief.shortened, true);
      assert.equal(brief.detail, detailRef);
      assert.equal(brief.nextSeq, page.nextSeq);
      assert.equal(brief.hasMore, page.hasMore);
      assert.equal(brief.count, items.length);
      assert.deepEqual(page, before);
      // A fresh reader can continue using the brief without opening details.
      afterSeq = brief.nextSeq;
      cursors.push([afterSeq, brief.hasMore]);
    }
    assert.deepEqual(cursors, [[2, true], [4, true], [6, false]]);
    assert.deepEqual(retained.flatMap(page => page.items), events);
  });
}

test('a large final history page retains false hasMore and the actual sequence', () => {
  const page = { ok: true, kind: 'history', count: 1,
    items: [{ ...events[0], seq: 347 }], nextSeq: 347, hasMore: false };
  const brief = JSON.parse(formatBounded(page, { writeDetail: () => detailRef }));
  assert.equal(brief.nextSeq, 347);
  assert.equal(brief.hasMore, false);
  assert.equal(brief.detail, detailRef);
});

test('an already-small empty history page preserves zero without writing details', () => {
  const page = { ok: true, kind: 'history', count: 0, items: [], nextSeq: 0, hasMore: false };
  let writes = 0;
  const brief = JSON.parse(formatBounded(page, { writeDetail: () => { writes += 1; return detailRef; } }));
  assert.deepEqual(brief, page);
  assert.equal(writes, 0);
});
