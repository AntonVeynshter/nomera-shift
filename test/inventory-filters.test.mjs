import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeInventoryFilter, projectInventory } from '../src/inventory.mjs';

const STATES = ['open', 'in_progress', 'waiting', 'blocked', 'awaiting_author', 'completed', 'cancelled'];
const EMPTY_COUNTS = {
  open: 0, in_progress: 0, waiting: 0, blocked: 0,
  awaiting_author: 0, completed: 0, cancelled: 0,
};
const FILTER = {
  state: 'open', role: 'quality.reviewer', resource: 'Build.cpu',
  literal: 'Review', runId: 'retained-run',
};

function authority(rows) {
  return {
    projectId: 'inventory-filter-fixture',
    authorityPath: 'C:/fixtures/inventory-filters.sqlite',
    ledger: { seq: 1, nativeRevision: 'ledger-1' },
    resources: new Map(),
    tasks: new Map(rows.map(row => [row.id, {
      nativeRevision: 'native-' + row.id,
      task: { projectId: 'inventory-filter-fixture', revision: 1, ...row },
    }])),
  };
}

function card(id, fields = {}) {
  return {
    id, title: 'Review save', state: 'open',
    role: 'quality.reviewer', resource: 'Build.cpu',
    run: { runId: 'retained-run' },
    ...fields,
  };
}

function mixedAuthority() {
  return authority([
    card('z-role-case', { role: 'Quality.reviewer' }),
    { id: 'i-unassigned', title: 'Review save', state: 'open' },
    card('h-resource-case', { resource: 'build.cpu' }),
    card('g-resource-prefix', { resource: 'Build.cpu.backup' }),
    card('f-role-prefix', { role: 'quality.reviewer.backup' }),
    card('e-waiting', { state: 'waiting' }),
    card('d-other-title', { title: 'Unrelated work' }),
    card('c-other-run', { run: { runId: 'retained-run-extra' } }),
    card('b-history', { run: { runId: 'another-run' }, runHistory: [{ runId: 'retained-run' }] }),
    card('a-current'),
  ]);
}

const ids = result => result.tasks.map(task => task.id);
const filterError = { code: 'INVENTORY_FILTER_INVALID' };
const snapshotError = { code: 'INVENTORY_SNAPSHOT_CHANGED' };

test('normalization preserves all five supplied filter values and omits undefined fields', () => {
  const values = { ...FILTER, literal: ' Review ', runId: ' retained-run ' };
  assert.deepEqual(normalizeInventoryFilter(values), values);
  assert.deepEqual(normalizeInventoryFilter(), {});
  assert.deepEqual(normalizeInventoryFilter({
    state: undefined, role: undefined, resource: undefined, literal: undefined, runId: undefined,
  }), {});
});

test('state normalization accepts exactly the seven declared states', () => {
  for (const state of STATES) {
    assert.deepEqual(normalizeInventoryFilter({ state }), { state });
  }
});

test('state normalization rejects ordinary invalid values without treating them as no filter', () => {
  for (const state of ['', ' ', 'Open', 'cancelled ', 'canceled', 'unknown', null, 0, []]) {
    assert.throws(() => normalizeInventoryFilter({ state }), filterError, String(state));
  }
});

test('role IDs retain exact text and use the 200 UTF-16-unit boundary', () => {
  for (const role of ['quality.reviewer', 'review team', 'Ø'.repeat(200), '\u{1f3e8}'.repeat(100)]) {
    assert.deepEqual(normalizeInventoryFilter({ role }), { role });
  }
});

test('role IDs reject surrounding whitespace and values beyond 200 UTF-16 units', () => {
  for (const role of ['', ' ', ' reviewer', 'reviewer ', '\treviewer', 'reviewer\n',
    'Ø'.repeat(201), '\u{1f3e8}'.repeat(101), null, 5, []]) {
    assert.throws(() => normalizeInventoryFilter({ role }), filterError, String(role));
  }
});

test('resource IDs accept the M03 alphabet and the inclusive 128-character boundary', () => {
  for (const resource of ['A', '0', 'Build.cpu_1:slot-2', 'A'.repeat(128)]) {
    assert.deepEqual(normalizeInventoryFilter({ resource }), { resource });
  }
});

test('resource IDs reject invalid starts, non-ASCII text, excess length and trailing newlines', () => {
  for (const resource of ['', ' ', '_cpu', '-cpu', '.cpu', ':cpu', 'cpu/gpu', 'cpu\\gpu',
    'Ŧower', 'cpu slot', 'A'.repeat(129), 'cpu\n', 'cpu\r\n', null, 5, []]) {
    assert.throws(() => normalizeInventoryFilter({ resource }), filterError, String(resource));
  }
});

test('literal and run filters keep their existing exact-text and 200 UTF-8-byte rules', () => {
  for (const key of ['literal', 'runId']) {
    for (const value of ['x'.repeat(200), 'Ø'.repeat(100), ' x ']) {
      assert.deepEqual(normalizeInventoryFilter({ [key]: value }), { [key]: value });
    }
    for (const value of ['', ' ', 'x'.repeat(201), 'Ø'.repeat(101),
      'a\nb', 'x\u007f', '\ud800', null, 7]) {
      assert.throws(() => normalizeInventoryFilter({ [key]: value }), filterError);
    }
  }
});

test('role matching is exact and case-sensitive, including missing roles', () => {
  assert.deepEqual(ids(projectInventory(mixedAuthority(), { role: 'quality.reviewer' })), [
    'a-current', 'b-history', 'c-other-run', 'd-other-title',
    'e-waiting', 'g-resource-prefix', 'h-resource-case',
  ]);
});

test('resource matching is exact and case-sensitive, including missing resources', () => {
  assert.deepEqual(ids(projectInventory(mixedAuthority(), { resource: 'Build.cpu' })), [
    'a-current', 'b-history', 'c-other-run', 'd-other-title',
    'e-waiting', 'f-role-prefix', 'z-role-case',
  ]);
});

test('all five filters combine by AND and include both current and historical exact run matches', () => {
  const result = projectInventory(mixedAuthority(), FILTER);
  assert.deepEqual(ids(result), ['a-current', 'b-history']);
  assert.deepEqual(result.filter, FILTER);
  assert.equal(result.total, 2);
  assert.equal(result.sourceTotal, 10);
  assert.deepEqual(result.countsByState, { ...EMPTY_COUNTS, open: 2 });
});

test('filtered pages retain global matching counts, source coverage and deterministic task order', () => {
  const source = authority([
    card('z-unmatched', { role: 'other', state: 'blocked' }),
    card('d', { state: 'blocked' }),
    card('c', { state: 'completed' }),
    card('b', { state: 'in_progress' }),
    card('a'),
  ]);
  const before = structuredClone(source);
  const query = { role: 'quality.reviewer', resource: 'Build.cpu' };
  const first = projectInventory(source, { ...query, limit: 2 });
  const second = projectInventory(source, {
    ...query, offset: first.nextOffset, limit: 2, snapshotId: first.snapshotId,
  });
  const end = projectInventory(source, { ...query, offset: 4, limit: 2, snapshotId: first.snapshotId });
  assert.deepEqual(ids(first), ['a', 'b']);
  assert.deepEqual(ids(second), ['c', 'd']);
  assert.deepEqual(ids(end), []);
  assert.deepEqual([first.offset, second.offset, end.offset], [0, 2, 4]);
  assert.deepEqual([first.returned, second.returned, end.returned], [2, 2, 0]);
  assert.deepEqual([first.nextOffset, second.nextOffset, end.nextOffset], [2, null, null]);
  for (const page of [first, second, end]) {
    assert.equal(page.total, 4);
    assert.equal(page.sourceTotal, 5);
    assert.equal(page.snapshotId, first.snapshotId);
    assert.deepEqual(page.filter, query);
    assert.deepEqual(page.countsByState, {
      ...EMPTY_COUNTS, open: 1, in_progress: 1, blocked: 1, completed: 1,
    });
  }
  assert.deepEqual(source, before);
});

test('no matching role yields an empty filtered page with explicit source coverage', () => {
  const result = projectInventory(mixedAuthority(), { role: 'unfilled.role' });
  assert.deepEqual(ids(result), []);
  assert.equal(result.total, 0);
  assert.equal(result.sourceTotal, 10);
  assert.equal(result.returned, 0);
  assert.equal(result.nextOffset, null);
  assert.deepEqual(result.countsByState, EMPTY_COUNTS);
});

test('cancelled cards remain visible and distinct from completed cards in projection and counts', () => {
  const source = authority(STATES.map((state, index) => card('card-' + index, { state })).reverse());
  const all = projectInventory(source);
  assert.deepEqual(ids(all), ['card-0', 'card-1', 'card-2', 'card-3', 'card-4', 'card-5', 'card-6']);
  assert.deepEqual(all.tasks.map(task => task.state), STATES);
  assert.equal(all.total, 7);
  assert.deepEqual(all.countsByState, {
    open: 1, in_progress: 1, waiting: 1, blocked: 1,
    awaiting_author: 1, completed: 1, cancelled: 1,
  });
  assert.equal(Object.hasOwn(all, 'sourceTotal'), false);
  for (const [state, expectedId] of [['cancelled', 'card-6'], ['completed', 'card-5']]) {
    const filtered = projectInventory(source, { state });
    assert.deepEqual(ids(filtered), [expectedId]);
    assert.equal(filtered.total, 1);
    assert.equal(filtered.sourceTotal, 7);
    assert.deepEqual(filtered.countsByState, { ...EMPTY_COUNTS, [state]: 1 });
  }
});

test('continuation binds every filter value and rejects changing or dropping a filter', () => {
  const source = mixedAuthority();
  const first = projectInventory(source, { ...FILTER, limit: 1 });
  const alternatives = {
    state: 'waiting', role: 'quality.reviewer.backup', resource: 'Build.gpu',
    literal: 'Unrelated', runId: 'another-run',
  };
  for (const [key, value] of Object.entries(alternatives)) {
    assert.throws(() => projectInventory(source, {
      ...FILTER, [key]: value, offset: 1, limit: 1, snapshotId: first.snapshotId,
    }), snapshotError, 'changed ' + key);
    const without = { ...FILTER };
    delete without[key];
    assert.throws(() => projectInventory(source, {
      ...without, offset: 1, limit: 1, snapshotId: first.snapshotId,
    }), snapshotError, 'omitted ' + key);
  }
});

test('a change outside the filtered result still invalidates continuation of the authority snapshot', () => {
  const source = mixedAuthority();
  const first = projectInventory(source, { ...FILTER, limit: 1 });
  source.tasks.get('z-role-case').task.title = 'Changed outside the selected role';
  assert.throws(() => projectInventory(source, {
    ...FILTER, offset: 1, limit: 1, snapshotId: first.snapshotId,
  }), snapshotError);
  const fresh = projectInventory(source, FILTER);
  assert.deepEqual(ids(fresh), ['a-current', 'b-history']);
  assert.notEqual(fresh.snapshotId, first.snapshotId);
  assert.equal(fresh.authorityId, first.authorityId);
});

test('literal search stays confined to ID/title and run search stays exact across retained history', () => {
  const source = authority([
    card('d', { title: 'Other', role: 'Needle', run: { runId: 'Run-AB' } }),
    card('c', { title: 'Needle', run: { runId: 'run-a' } }),
    card('b', { title: 'Other', run: { runId: 'other' }, runHistory: [{ runId: 'Run-A' }] }),
    card('a', { title: 'Needle', run: { runId: 'Run-A' } }),
    { id: 'Needle-id', title: 'Other', state: 'open' },
  ]);
  assert.deepEqual(ids(projectInventory(source, { literal: 'Needle' })), ['Needle-id', 'a', 'c']);
  assert.deepEqual(ids(projectInventory(source, { literal: 'needle' })), []);
  assert.deepEqual(ids(projectInventory(source, { runId: 'Run-A' })), ['a', 'b']);
  assert.deepEqual(ids(projectInventory(source, { literal: 'Needle', runId: 'Run-A' })), ['a']);
});

test('existing literal/run continuation still rejects changed filters and changed source', () => {
  const source = mixedAuthority();
  const query = { literal: 'Review', runId: 'retained-run' };
  const first = projectInventory(source, { ...query, limit: 1 });
  assert.throws(() => projectInventory(source, {
    ...query, literal: 'Unrelated', offset: 1, snapshotId: first.snapshotId,
  }), snapshotError);
  source.tasks.get('c-other-run').task.title = 'Changed nonmatching run';
  assert.throws(() => projectInventory(source, {
    ...query, offset: 1, snapshotId: first.snapshotId,
  }), snapshotError);
});
