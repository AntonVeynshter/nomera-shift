import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore, readTaskSnapshot } from '../src/store.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';

const INTERVAL = 15 * 60 * 1000;
const EMPTY = () => ({ removed: 0, remainingBytes: 0, hasMore: false });

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-pusk-store-details-'));
  const handles = [], dbPath = join(directory, 'coordination.sqlite');
  let clock = Date.parse('2026-12-12T00:00:00.000Z');
  t.after(() => {
    const failures = [];
    for (const handle of handles.reverse()) {
      try { handle.close(); } catch (error) { failures.push(error); }
    }
    if (failures.length) {
      t.diagnostic('Retained own Store detail fixture: ' + directory);
      throw new AggregateError(failures, 'Own Store detail handles did not close.');
    }
    rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    assert.equal(existsSync(directory), false);
    t.diagnostic('Removed own Store detail fixture: ' + directory);
  });
  const settings = { dbPath, projectId: 'store-details-fixture', now: () => clock, authorize: () => true };
  const open = more => {
    const handle = openStore({ ...settings, ...more });
    handles.push(handle);
    return handle;
  };
  const initial = open({ initialize: true });
  initial.createTask({ id: 'subject', title: 'Store cleanup boundary', acceptance: 'Inspect the fixture.' }, {
    requestId: 'create-subject', actor: { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'Fixture' },
  });
  const task = initial.getTask('subject'), events = initial.events({ taskId: 'subject' });
  initial.close();
  return {
    dbPath, settings, open, task, events,
    advance: ms => { clock += ms; },
    phase() {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const raw = db.prepare("SELECT value FROM meta WHERE key='receiptMaintenance'").get().value;
        return { raw, value: JSON.parse(raw) };
      } finally { db.close(); }
    },
  };
}

test('Store forwards the original cleanup budget and persists detail continuation across closed handles', t => {
  const f = fixture(t), context = createExecutionContext({ deadlineMs: 30000 });
  const observed = [];
  let complete = false;
  const cleanupDetails = options => {
    assert.equal(options.operationContext, context);
    assert.equal(options.batchSize, 128);
    const probe = new DatabaseSync(f.dbPath, { timeout: 0 });
    try {
      probe.exec('BEGIN IMMEDIATE');
      const phase = JSON.parse(probe.prepare("SELECT value FROM meta WHERE key='receiptMaintenance'").get().value);
      assert.equal(typeof phase.ownerId, 'string');
      assert.equal(phase.detailsState, 'pending');
      observed.push(phase);
      probe.exec('ROLLBACK');
    } finally { probe.close(); }
    return { removed: 1, remainingBytes: complete ? 0 : 12, hasMore: !complete };
  };
  const first = f.open({ operationContext: context, cleanupDetails });
  assert.deepEqual(first.getTask('subject'), f.task);
  // A Store operation may make several bounded native calls. Keep this
  // phase pending until after the actual handle closes.
  assert.ok(observed.length > 0);
  const firstBatches = observed.length;
  first.close();
  const handedOff = f.phase().value;
  assert.equal(handedOff.ownerId, null);
  assert.equal(handedOff.pending, false);
  assert.equal(handedOff.detailsState, 'pending');
  complete = true;

  const second = f.open({ operationContext: context, cleanupDetails });
  assert.deepEqual(second.getTask('subject'), f.task);
  assert.equal(observed.length, firstBatches + 1);
  const completed = f.phase().value;
  assert.equal(completed.ownerId, null);
  assert.equal(completed.pending, false);
  assert.equal(completed.detailsState, 'complete');
  for (const field of ['cycle', 'startedAt', 'nextAtMs']) assert.equal(completed[field], handedOff[field]);
  assert.ok(completed.generation > handedOff.generation);
  assert.deepEqual(second.events({ taskId: 'subject' }), f.events);
  assert.equal(observed.length, firstBatches + 1);
  second.close();

  f.advance(INTERVAL);
  const before = f.phase().raw;
  const forbidden = () => assert.fail('Read-only Store must not run detail cleanup');
  const readOnly = f.open({ readOnly: true, cleanupDetails: forbidden });
  assert.deepEqual(readOnly.getTask('subject'), f.task);
  assert.deepEqual(readTaskSnapshot({ ...f.settings, cleanupDetails: forbidden }, 'subject'), f.task);
  assert.equal(f.phase().raw, before);
});

test('Store retains a known read when cleanup has an unknown effect and a reopened handle does not repeat it', t => {
  const f = fixture(t);
  let calls = 0;
  const failing = () => {
    calls++;
    throw Object.assign(new Error('Fixture cleanup failed after an unknown filesystem effect.'), { code: 'FIXTURE_CLEANUP' });
  };
  const first = f.open({ cleanupDetails: failing });
  assert.deepEqual(first.getTask('subject'), f.task);
  assert.equal(calls, 1);
  first.close();
  const afterFailure = f.phase().value;
  assert.equal(typeof afterFailure.ownerId, 'string');
  assert.equal(afterFailure.detailsState, 'pending');

  const second = f.open({ cleanupDetails: failing });
  assert.deepEqual(second.getTask('subject'), f.task);
  assert.deepEqual(second.events({ taskId: 'subject' }), f.events);
  assert.equal(calls, 1);
  assert.deepEqual(f.phase().value, afterFailure);
  second.close();

  f.advance(INTERVAL);
  const third = f.open({ cleanupDetails: () => { calls++; return EMPTY(); } });
  assert.deepEqual(third.getTask('subject'), f.task);
  assert.equal(calls, 2);
  assert.equal(f.phase().value.detailsState, 'complete');
});
