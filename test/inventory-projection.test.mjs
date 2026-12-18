import test from 'node:test';
import assert from 'node:assert/strict';
import { projectInventory } from '../src/inventory.mjs';
import { ShiftError } from '../src/errors.mjs';

const states = ['open', 'in_progress', 'waiting', 'blocked', 'awaiting_author', 'completed'];
const nativeToken = digit => String(digit).repeat(64);
const clone = value => JSON.parse(JSON.stringify(value));
const errorCode = code => error => error instanceof ShiftError && error.code === code;

function fixture(count = states.length) {
  const tasks = new Map();
  for (let index = 0; index < count; index++) {
    const id = 'card-' + String(index).padStart(3, '0');
    tasks.set(id, {
      nativeRevision: nativeToken(index % 9 + 1),
      task: {
        id, projectId: 'fixture-project', revision: index + 1,
        title: 'Fixture card ' + index, state: states[index % states.length],
        priority: index % 5, role: 'fixture-role', resource: 'resource-b',
        assignment: { sessionUuid: '00000000-0000-4000-8000-000000000001', expiresAt: '2099-01-01T00:00:00.000Z' },
        dependencies: ['unfinished-dependency'],
        blocker: 'resource_busy',
        comments: [{ id: 'note-' + index, text: 'Keep this note.', references: ['evidence://note-' + index] }],
        createdAt: '2000-01-01T00:00:00.000Z',
        updatedAt: '2000-01-01T00:00:00.000Z',
      },
    });
  }
  const resources = new Map(['resource-b', 'resource-a'].map((id, index) => [id, {
    resourceId: id, nativeRevision: nativeToken(index + 7),
    record: { resourceId: id, owner: 'fixture-owner', references: ['evidence://resource-' + index] },
  }]));
  return {
    projectId: 'fixture-project',
    authorityPath: '/fixture/authority-a',
    tasks, resources,
    ledger: { seq: 42, nativeRevision: nativeToken(9) },
  };
}

function reorder(value) {
  if (Array.isArray(value)) return value.map(reorder);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reorder(item)]));
  }
  return value;
}

test('all task states and ineligible-for-next cards survive without age filtering', () => {
  const source = fixture();
  const result = projectInventory(source);
  assert.equal(result.schema, 'shift.task-inventory.v1');
  assert.equal(result.projectId, source.projectId);
  assert.equal(result.total, 6);
  assert.equal(result.returned, 6);
  assert.equal(result.nextOffset, null);
  assert.deepEqual(result.tasks.map(task => task.state), states);
  assert.deepEqual(result.countsByState, {
    ...Object.fromEntries(states.map(state => [state, 1])), cancelled: 0,
  });
  for (const task of result.tasks) {
    assert.deepEqual(task.assignment, source.tasks.get(task.id).task.assignment);
    assert.deepEqual(task.dependencies, ['unfinished-dependency']);
    assert.equal(task.blocker, 'resource_busy');
    assert.equal(task.createdAt, '2000-01-01T00:00:00.000Z');
  }
});

test('full reference-bearing projections are detached copies with no clipping', () => {
  const source = fixture();
  const task = source.tasks.get('card-000').task;
  task.futureExtension = { nested: { references: ['evidence://future'], nullable: null } };
  task.comments[0].text = 'x'.repeat(12000);
  task.runHistory = [{ evidence: { paths: ['evidence://run'], details: [{ text: 'preserve' }] } }];
  const result = projectInventory(source, { limit: 1 });
  assert.deepEqual(result.tasks[0], task);
  assert.equal(result.tasks[0].comments[0].text.length, 12000);
  result.tasks[0].futureExtension.nested.references.push('evidence://caller-only');
  result.tasks[0].comments[0].text = 'caller changed';
  assert.deepEqual(task.futureExtension.nested.references, ['evidence://future']);
  assert.equal(task.comments[0].text.length, 12000);
});

test('fingerprints are independent of map/key order and page size', () => {
  const source = fixture();
  const reversed = {
    ...source,
    tasks: new Map([...source.tasks].reverse().map(([id, entry]) => [id, reorder(entry)])),
    resources: new Map([...source.resources].reverse().map(([id, entry]) => [id, reorder(entry)])),
    ledger: reorder(source.ledger),
  };
  const first = projectInventory(source, { limit: 1 });
  const second = projectInventory(reversed, { limit: 100 });
  assert.equal(first.authorityId, second.authorityId);
  assert.equal(first.snapshotId, second.snapshotId);
  assert.deepEqual(second.tasks.map(task => task.id), [...source.tasks.keys()]);
});

test('distinct lone-surrogate and Unicode IDs have a deterministic total order', () => {
  const source = fixture(0);
  const template = fixture(1).tasks.get('card-000');
  const ids = ['card-\uD801', 'card-\u03A9', 'card-\uD800', 'card-\u00E9', 'card-\uD83D\uDE00'];
  source.tasks = new Map(ids.map(id => [id, {
    ...clone(template), task: { ...clone(template.task), id },
  }]));
  source.resources = new Map(ids.map(id => {
    const resourceId = 'resource-' + id.slice(5);
    return [resourceId, {
      resourceId, nativeRevision: nativeToken(7), record: { resourceId },
    }];
  }));
  const reversed = {
    ...source,
    tasks: new Map([...source.tasks].reverse()),
    resources: new Map([...source.resources].reverse()),
  };
  const first = projectInventory(source);
  const second = projectInventory(reversed);
  assert.equal(first.authorityId, second.authorityId);
  assert.equal(first.snapshotId, second.snapshotId);
  assert.deepEqual(first.tasks.map(task => task.id), [
    'card-\u00E9', 'card-\u03A9', 'card-\uD800', 'card-\uD801', 'card-\uD83D\uDE00',
  ]);
  assert.deepEqual(second.tasks, first.tasks);
});

test('contiguous pages cover the pinned snapshot without a completeness claim', () => {
  const source = fixture();
  const first = projectInventory(source, { limit: 2 });
  const pages = [first];
  while (pages.at(-1).nextOffset !== null) {
    pages.push(projectInventory(source, {
      offset: pages.at(-1).nextOffset, limit: 2, snapshotId: first.snapshotId,
    }));
  }
  assert.deepEqual(pages.map(page => page.offset), [0, 2, 4]);
  assert.deepEqual(pages.map(page => page.returned), [2, 2, 2]);
  assert.deepEqual(pages.flatMap(page => page.tasks.map(task => task.id)), [...source.tasks.keys()]);
  for (const page of pages) {
    assert.equal(page.snapshotId, first.snapshotId);
    assert.equal(page.total, 6);
    assert.deepEqual(page.countsByState, first.countsByState);
    assert.equal(Object.hasOwn(page, 'complete'), false);
  }
  const finalOnly = projectInventory(source, { offset: 4, limit: 2, snapshotId: first.snapshotId });
  assert.equal(finalOnly.nextOffset, null);
  assert.equal(finalOnly.returned, 2);
  assert.equal(Object.hasOwn(finalOnly, 'complete'), false);
});

test('later pages require a snapshot even when requesting only the final page', () => {
  assert.throws(() => projectInventory(fixture(), { offset: 4 }), errorCode('INVENTORY_SNAPSHOT_REQUIRED'));
  assert.throws(() => projectInventory(fixture(), { offset: 6 }), errorCode('INVENTORY_SNAPSHOT_REQUIRED'));
});

test('a new reference outside the selected page invalidates its old snapshot', () => {
  const source = fixture();
  const first = projectInventory(source, { limit: 1 });
  source.tasks.get('card-005').task.futureReference = { source: 'evidence://new-reference' };
  assert.throws(() => projectInventory(source, {
    offset: 1, limit: 1, snapshotId: first.snapshotId,
  }), errorCode('INVENTORY_SNAPSHOT_CHANGED'));
  const fresh = projectInventory(source, { limit: 1 });
  assert.notEqual(fresh.snapshotId, first.snapshotId);
  assert.equal(fresh.authorityId, first.authorityId);
});

test('authority identity is opaque and a token cannot cross authorities', () => {
  const source = fixture();
  const first = projectInventory(source);
  const other = { ...source, authorityPath: '/fixture/authority-b' };
  const second = projectInventory(other);
  assert.notEqual(first.authorityId, second.authorityId);
  assert.notEqual(first.snapshotId, second.snapshotId);
  assert.throws(() => projectInventory(other, {
    offset: 1, snapshotId: first.snapshotId,
  }), errorCode('INVENTORY_SNAPSHOT_CHANGED'));
  const serialized = JSON.stringify(first);
  assert.equal(serialized.includes(source.authorityPath), false);
  assert.equal(Object.hasOwn(first, 'resources'), false);
  assert.equal(Object.hasOwn(first, 'ledger'), false);
  for (const entry of [...source.tasks.values(), ...source.resources.values(), source.ledger]) {
    assert.equal(serialized.includes(entry.nativeRevision), false);
  }
});

test('an unknown state beyond the requested page rejects the whole source', () => {
  const source = fixture();
  source.tasks.get('card-005').task.state = 'future-state';
  assert.throws(() => projectInventory(source, { offset: 0, limit: 1 }), errorCode('INVENTORY_SOURCE_INVALID'));
});

test('invalid and duplicate identities or a project mismatch cannot become a partial page', () => {
  const mutations = [
    source => { source.tasks.get('card-005').task.id = ''; },
    source => { source.tasks.get('card-005').task.id = 'different-id'; },
    source => { source.tasks.set('alias', clone(source.tasks.get('card-000'))); },
    source => { source.tasks.get('card-005').task.projectId = 'other-project'; },
    source => { source.tasks.get('card-005').task.revision = 0; },
    source => { source.resources.get('resource-b').record.resourceId = 'other-resource'; },
    source => { source.resources.set('alias', clone(source.resources.get('resource-a'))); },
  ];
  for (const mutate of mutations) {
    const source = fixture();
    mutate(source);
    assert.throws(() => projectInventory(source, { limit: 1 }), errorCode('INVENTORY_SOURCE_INVALID'));
  }
});

test('resources, ledger and native revisions all participate in the snapshot', () => {
  const mutations = [
    source => { source.resources.get('resource-b').record.references.push('evidence://new-resource-reference'); },
    source => { source.ledger.seq++; },
    source => { source.ledger.nativeRevision = 'changed-ledger-revision'; },
    source => { source.tasks.get('card-005').nativeRevision = 'changed-task-revision'; },
  ];
  for (const mutate of mutations) {
    const source = fixture();
    const first = projectInventory(source, { limit: 1 });
    mutate(source);
    assert.throws(() => projectInventory(source, {
      offset: 1, limit: 1, snapshotId: first.snapshotId,
    }), errorCode('INVENTORY_SNAPSHOT_CHANGED'));
  }
});

test('offset and limit boundaries are explicit, including the empty terminal page', () => {
  const source = fixture(30);
  const first = projectInventory(source);
  assert.equal(first.returned, 25);
  assert.equal(first.nextOffset, 25);
  assert.equal(projectInventory(source, { limit: 1 }).returned, 1);
  assert.equal(projectInventory(source, { limit: 100 }).returned, 30);
  const end = projectInventory(source, { offset: 30, snapshotId: first.snapshotId });
  assert.deepEqual(end.tasks, []);
  assert.equal(end.nextOffset, null);
  assert.equal(Object.hasOwn(end, 'complete'), false);
  for (const offset of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, null, '1']) {
    assert.throws(() => projectInventory(source, { offset, snapshotId: first.snapshotId }), errorCode('INVENTORY_PAGE_INVALID'));
  }
  for (const limit of [0, 101, -1, 1.5, NaN, Infinity, null, '2']) {
    assert.throws(() => projectInventory(source, { limit }), errorCode('INVENTORY_PAGE_INVALID'));
  }
  assert.throws(() => projectInventory(source, { offset: 31, snapshotId: first.snapshotId }), errorCode('INVENTORY_PAGE_INVALID'));
  assert.throws(() => projectInventory(source, { snapshotId: 1 }), errorCode('INVENTORY_PAGE_INVALID'));
  assert.throws(() => projectInventory(source, { complete: true }), errorCode('INVENTORY_PAGE_INVALID'));
});

test('an empty authority remains explicitly scoped and makes no complete claim', () => {
  const source = fixture(0);
  const result = projectInventory(source);
  assert.equal(result.projectId, 'fixture-project');
  assert.equal(result.total, 0);
  assert.equal(result.returned, 0);
  assert.equal(result.nextOffset, null);
  assert.deepEqual(result.countsByState, {
    ...Object.fromEntries(states.map(state => [state, 0])), cancelled: 0,
  });
  assert.equal(Object.hasOwn(result, 'complete'), false);
});

test('unsupported JSON values fail rather than silently dropping unknown fields', () => {
  for (const value of [undefined, () => {}, BigInt(1), NaN]) {
    const source = fixture();
    source.tasks.get('card-005').task.futureExtension = value;
    assert.throws(() => projectInventory(source, { limit: 1 }), errorCode('INVENTORY_SOURCE_INVALID'));
  }
  const source = fixture();
  source.tasks.get('card-005').task.futureExtension = source.tasks.get('card-005').task;
  assert.throws(() => projectInventory(source, { limit: 1 }), errorCode('INVENTORY_SOURCE_INVALID'));
});
