// Import refuses a retained assignment that no ownership operation could end
// and reports each unsupported shape with
// its task ID before any destination is written; addressable shapes still import.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importStore } from '../src/sqlite-import.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { openStore } from '../src/store.mjs';

const actor = { sessionUuid: randomUUID(), name: 'Import fixture holder', role: null };

function source(t) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-import-retained-shapes-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const projectId = 'import-shapes-' + randomUUID();
  const options = { adapter: 'sqlite', dbPath: join(directory, 'source.sqlite'), projectId,
    initialize: true, authorize: () => true, rolePolicies: { work: { capacity: 4 } } };
  const store = openStore(options);
  let sequence = 0;
  const context = task => ({ actor, requestId: 'shape-' + ++sequence, ...(task ? {
    expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}) });
  try {
    store.createTask({ id: 'held', title: 'Held work', acceptance: 'Keep it.', role: 'work' }, context());
    store.claimTask('held', {}, context(store.getTask('held')));
    store.createTask({ id: 'peer', title: 'Peer work', acceptance: 'Keep it.', role: 'work' }, context());
  } finally { store.close(); }
  const client = createSqliteClient({ dbPath: options.dbPath, projectId, readOnly: true });
  let data;
  try { data = client.call('export'); } finally { client.close(); }
  return { directory, projectId, data };
}

function importInto(directory, projectId, data, name) {
  const dbPath = join(directory, name + '.sqlite');
  return importStore({ dbPath, projectId, data });
}
const held = data => data.tasks.find(entry => entry.task.id === 'held').task;

const refused = [
  ['assignment generation ahead of the task', task => { task.assignment.generation = task.assignmentGeneration + 1; }],
  ['task generation ahead of the assignment', task => { task.assignmentGeneration += 3; }],
  ['assignment generation zero', task => { task.assignment.generation = 0; }],
  ['exhausted task generation', task => {
    task.assignmentGeneration = Number.MAX_SAFE_INTEGER; task.assignment.generation = Number.MAX_SAFE_INTEGER; }],
  ['numeric ID', task => { task.assignment.id = 7; }],
  ['empty ID', task => { task.assignment.id = ''; }],
  ['blank ID', task => { task.assignment.id = '   '; }],
  ['201-character ID', task => { task.assignment.id = 'x'.repeat(201); }],
];

test('import refuses every retained assignment that no operation could end, naming the task', t => {
  const { directory, projectId, data } = source(t);
  assert.deepEqual(importInto(directory, projectId, structuredClone(data), 'control'), { projectId, imported: true });
  for (const [index, [name, edit]] of refused.entries()) {
    const damaged = structuredClone(data);
    edit(held(damaged));
    assert.throws(() => importInto(directory, projectId, damaged, 'refused-' + index), error =>
      error.code === 'LEGACY_EXPORT_INVALID' && error.details?.taskId === 'held' &&
      error.details?.field === 'tasks["held"].assignment', name);
  }
});

test('import keeps every retained assignment that an operation can still end', t => {
  const { directory, projectId, data } = source(t);
  const kept = [
    ['null ID', task => { task.assignment.id = null; }],
    ['absent ID', task => { delete task.assignment.id; }],
    ['200-character ID', task => { task.assignment.id = 'y'.repeat(200); }],
    ['ID with surrounding spaces', task => { task.assignment.id = ' kept '; }],
  ];
  for (const [index, [name, edit]] of kept.entries()) {
    const shaped = structuredClone(data);
    edit(held(shaped));
    assert.deepEqual(importInto(directory, projectId, shaped, 'kept-' + index), { projectId, imported: true }, name);
  }
});

test('the legacy v1 snapshot path refuses the same shapes before any destination is opened', t => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/beads-export-v1.json', import.meta.url), 'utf8'));
  const directory = mkdtempSync(join(tmpdir(), 'shift-import-retained-legacy-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const assigned = fixture.tasks.find(entry => entry.task.assignment)?.task;
  assert.ok(assigned, 'The captured legacy fixture holds an assigned task.');
  for (const [index, [name, edit]] of refused.entries()) {
    const damaged = structuredClone(fixture);
    edit(damaged.tasks.find(entry => entry.task.id === assigned.id).task);
    let opened = false;
    const client = { call() { opened = true; throw new Error('The destination must not be called.'); } };
    assert.throws(() => importStore({ dbPath: join(directory, 'legacy-' + index + '.sqlite'),
      projectId: fixture.projectId, data: damaged, client }), error =>
      error.code === 'LEGACY_EXPORT_INVALID' && error.details?.taskId === assigned.id, name);
    assert.equal(opened, false, name);
  }
});
