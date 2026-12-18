import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openStore } from '../src/store.mjs';
import { beadsOptions } from './support/beads.mjs';

const context = (actor, task) => ({
  requestId: randomUUID(), actor,
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
});

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'shift-manual-criterion-'));
  const settings = { dbPath: join(dir, 'beads'), projectId: 'manual-criterion-fixture', ...beadsOptions() };
  const handles = [];
  const open = options => {
    const store = openStore({ ...settings, ...options });
    handles.push(store);
    return store;
  };
  t.after(() => {
    for (const store of handles) store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { store: open({ initialize: true }), open, actor: { sessionUuid: randomUUID(), name: 'Manual criterion fixture worker' } };
}

function readCreated(store, receipt) {
  assert.equal(receipt.operation, 'create');
  assert.equal(Object.hasOwn(receipt, 'task'), false);
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  assert.equal(task.state, receipt.result.state);
  return task;
}

test('fresh creation rejects malformed builtin manual criteria without publishing state', t => {
  const f = fixture(t);
  const input = {
    id: 'vt-manual-shape-' + randomUUID(),
    title: 'Builtin manual criterion fixture',
    resource: 'manual-criterion-fixture',
    acceptance: { requiresAuthorAcceptance: false },
  };
  const ctx = context(f.actor);
  const eventsBefore = f.store.events({});
  const malformed = [
    { type: 'manual' },
    { type: 'manual', description: '' },
    { type: 'manual', description: ' \t\n ' },
    { type: 'manual', description: null },
    { type: 'manual', description: 42 },
    { type: 'manual', description: [] },
    { type: 'manual', description: {} },
  ];
  for (const criterion of malformed) {
    assert.throws(() => f.store.createTask({
      ...input, acceptance: { ...input.acceptance, criterion },
    }, ctx), { code: 'INVALID_MANUAL_CRITERION' }, JSON.stringify(criterion));
    assert.throws(() => f.store.getTask(input.id), { code: 'TASK_NOT_FOUND' });
    assert.equal(f.store.getRequest(ctx.requestId), null);
    assert.deepEqual(f.store.events({}), eventsBefore);
  }
  const criterion = { type: 'manual', description: 'Review the corrected fixture.' };
  const corrected = f.store.createTask({
    ...input, acceptance: { ...input.acceptance, criterion },
  }, ctx);
  assert.equal(corrected.target.id, input.id);
  assert.deepEqual(readCreated(f.store, corrected).acceptance, { ...input.acceptance, criterion });
  assert.equal(corrected.eventSeq, eventsBefore.nextSeq + 1);
  assert.deepEqual(f.store.getRequest(ctx.requestId).result, corrected);
});

test('fresh creation preserves textual, valid manual and custom JSON criteria unchanged', t => {
  const f = fixture(t);
  const criteria = [
    '  Keep this criterion text unchanged.\n',
    { type: 'manual', description: '  Preserve this manual description.\n', extra: { retained: true } },
    { type: 'project-specific', description: null, nested: { type: 'manual' } },
    { expected: { values: ['custom', null, false, 3] } },
  ];
  for (const criterion of criteria) {
    const acceptance = { criterion, requiresAuthorAcceptance: false, fixtureMetadata: { retained: true } };
    const before = structuredClone(acceptance);
    const input = { id: 'vt-manual-valid-' + randomUUID(), title: 'Valid criterion fixture', acceptance };
    const created = f.store.createTask(input, context(f.actor));
    assert.equal(created.target.id, input.id);
    assert.deepEqual(readCreated(f.store, created).acceptance, before);
    assert.deepEqual(acceptance, before, 'creation must not rewrite the caller criterion');
  }
  const text = '  Legacy direct textual acceptance.\n';
  const direct = f.store.createTask({ title: 'Direct text fixture', acceptance: text }, context(f.actor));
  assert.deepEqual(readCreated(f.store, direct).acceptance, { criterion: text, requiresAuthorAcceptance: false });
});

test('manual criterion request replay preserves the original receipt and later task state', t => {
  const f = fixture(t);
  const input = {
    id: 'vt-manual-replay-' + randomUUID(), title: 'Durable manual replay fixture',
    acceptance: { criterion: { type: 'manual', description: 'Review this fixture.' }, requiresAuthorAcceptance: false },
  };
  const ctx = context(f.actor);
  const created = f.store.createTask(input, ctx);
  const first = readCreated(f.store, created);
  const claim = f.store.claimTask(input.id, {}, context(f.actor, first));
  const current = f.store.getTask(input.id);
  assert.equal(current.revision, claim.revision);
  assert.equal(current.revision, first.revision + 1);
  assert.equal(current.state, 'in_progress');
  const receipt = f.store.getRequest(ctx.requestId);
  const eventsBefore = f.store.events({});
  // A short receipt requires a TTL check, never a new admission or another write.
  const expiry = Date.parse(created.expiresAt);
  assert.equal(expiry - Date.parse(created.at), 24 * 60 * 60 * 1000);
  let now = expiry - 1;
  let reads = 0;
  const replayOnly = f.open({
    authorize: () => { throw new Error('Replay must not call current authorization.'); },
    now() { reads++; return now; },
  });
  assert.deepEqual(replayOnly.createTask(input, ctx), created);
  assert.ok(reads > 0);
  now = expiry;
  assert.throws(() => replayOnly.createTask(input, ctx), error =>
    error.code === 'ALREADY_COMMITTED' && error.details.committed.eventSeq === created.eventSeq
    && error.details.currentRevision === current.revision && error.details.replayed === false);
  assert.deepEqual(f.store.getTask(input.id), current);
  assert.deepEqual(f.store.getRequest(ctx.requestId), receipt);
  assert.deepEqual(f.store.events({}), eventsBefore);
});
