import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../src/store.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';

const PROJECT = 'metadata-upsert-native-control';
const NOW = Date.UTC(2026, 11, 13, 0);
const ACTOR = { sessionUuid: '33333333-3333-4333-8333-333333333333', name: 'Metadata control' };

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'shift-metadata-upsert-')));
  const options = { dbPath: join(root, 'authority.sqlite'), projectId: PROJECT, now: () => NOW };
  const handles = [];
  let complete = false;
  const track = (value, kind) => { handles.push({ value, kind }); return value; };
  t.after(() => {
    const errors = [];
    let closed = 0, removed = false;
    for (const handle of [...handles].reverse()) {
      if (handle.kind === 'raw') {
        try { if (handle.value.isTransaction === true) handle.value.exec('ROLLBACK'); }
        catch (error) { errors.push(error); }
      }
      try { handle.value.close(); closed++; }
      catch (error) { errors.push(error); }
    }
    if (complete && errors.length === 0 && closed === handles.length) {
      try { rmSync(root, { recursive: true, force: false }); removed = true; }
      catch (error) { errors.push(error); }
    }
    t.diagnostic((removed ? 'METADATA_UPSERT_FIXTURE_CLOSED ' : 'RETAINED_METADATA_UPSERT_FIXTURE ') +
      JSON.stringify({ root, closed, expected: handles.length, complete, removed,
        cleanupErrors: errors.map(error => ({ name: error.name, code: error.code, message: error.message })) }));
    if (errors.length) throw new AggregateError(errors, 'Metadata fixture cleanup failed; evidence retained.');
  });
  const writer = track(openStore({ ...options, initialize: true }), 'store');
  const reader = track(createSqliteClient({ ...options, readOnly: true }), 'client');
  const raw = track(new DatabaseSync(options.dbPath, { allowExtension: false }), 'raw');
  assert.equal(raw.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(raw.prepare('PRAGMA synchronous').get().synchronous, 2);
  return { root, writer, reader, raw, complete() { complete = true; } };
}

function domainState(f) {
  const { tasks, resources, ledger, rolePolicy, events, requestEvents, receipts } = f.reader.call('export');
  return {
    tasks, resources, ledger, rolePolicy, events, requestEvents, receipts,
    projection: f.raw.prepare('SELECT * FROM task_meta ORDER BY task_id').all(),
  };
}

function assertSingleCreate(before, after, outcome, input, requestId) {
  assert.equal(outcome.replayed, false);
  assert.equal(outcome.result.target.kind, 'task');
  assert.equal(outcome.result.target.id, input.id);
  assert.equal(after.ledger.seq, before.ledger.seq + 1);
  assert.equal(after.ledger.nativeRevision, (BigInt(before.ledger.nativeRevision) + 1n).toString());
  assert.equal(after.tasks.length, before.tasks.length + 1);
  assert.equal(after.resources.length, before.resources.length + 1);
  assert.equal(after.events.length, before.events.length + 1);
  assert.equal(after.requestEvents.length, before.requestEvents.length + 1);
  assert.equal(after.receipts.length, before.receipts.length + 1);
  assert.equal(after.projection.length, before.projection.length + 1);
  const task = after.tasks.find(entry => entry.task.id === input.id);
  assert.ok(task, 'The one new task must be present.');
  assert.equal(task.task.title, input.title);
  assert.equal(task.task.revision, 1);
  assert.equal(task.nativeRevision, '1');
  assert.ok(after.resources.some(entry => entry.resourceId === input.resource));
  const event = after.events.find(entry => entry.details.requestId === requestId);
  assert.ok(event, 'The one new permanent event must be present.');
  assert.equal(event.seq, after.ledger.seq);
  assert.equal(event.taskId, input.id);
  assert.equal(event.action, 'create');
  const fingerprint = after.requestEvents.find(entry => entry.requestId === requestId);
  const receipt = after.receipts.find(entry => entry.requestId === requestId);
  assert.ok(fingerprint);
  assert.ok(receipt);
  assert.equal(fingerprint.eventSeq, after.ledger.seq);
  assert.equal(fingerprint.digest, receipt.digest);
  assert.equal(receipt.eventSeq, after.ledger.seq);
  assert.deepEqual(receipt, outcome.result);
  assert.deepEqual(after.tasks.filter(entry => entry.task.id !== input.id), before.tasks);
  assert.deepEqual(after.resources.filter(entry => entry.resourceId !== input.resource), before.resources);
  assert.deepEqual(after.events.filter(entry => entry.details.requestId !== requestId), before.events);
  assert.deepEqual(after.requestEvents.filter(entry => entry.requestId !== requestId), before.requestEvents);
  assert.deepEqual(after.receipts.filter(entry => entry.requestId !== requestId), before.receipts);
  assert.deepEqual(after.projection.filter(entry => entry.task_id !== input.id), before.projection);
  assert.deepEqual(after.rolePolicy, before.rolePolicy);
}

test('a primed metadata UPSERT preserves rollback, fresh ledger writes and exact create replay after a native refusal', t => {
  const f = fixture(t);
  const input = id => ({
    id, title: id, resource: 'metadata-resource-' + randomUUID(),
    acceptance: 'Preserve one native create and its original request evidence.',
  });
  const options = { includeOutcome: true };
  const seed = input('metadata-seed-' + randomUUID());
  const seedContext = { actor: ACTOR, requestId: randomUUID() };
  const initial = domainState(f);
  assert.equal(initial.ledger.seq, 0);
  assert.equal(initial.ledger.nativeRevision, '1');
  const seeded = f.writer.createTask(seed, seedContext, options);
  const before = domainState(f);
  assertSingleCreate(initial, before, seeded, seed, seedContext.requestId);

  const target = input('metadata-target-' + randomUUID());
  const context = { actor: ACTOR, requestId: randomUUID() };
  const trigger = 'metadata_upsert_abort_' + randomUUID().replaceAll('-', '');
  let installed = false, setupError, refusal, refused = false, dropError;
  try {
    f.raw.exec('CREATE TRIGGER "' + trigger + '" BEFORE UPDATE ON meta ' +
      "WHEN NEW.key='ledger' BEGIN SELECT RAISE(ABORT, 'owntest'); END;");
    installed = true;
    try { f.writer.createTask(target, context, options); }
    catch (error) { refusal = error; refused = true; }
  } catch (error) {
    setupError = error;
  } finally {
    if (installed) {
      try { f.raw.exec('DROP TRIGGER "' + trigger + '"'); installed = false; }
      catch (error) { dropError = error; }
    }
  }
  if (dropError) {
    const primary = setupError ?? (refused ? refusal : dropError);
    throw new AggregateError(
      [setupError, ...(refused ? [refusal] : []), dropError].filter(error => error !== undefined),
      'The owned trigger could not be restored; preserve the refusal and fixture.',
      { cause: primary },
    );
  }
  if (setupError) throw setupError;
  assert.equal(refused, true, 'The installed ledger trigger must refuse the ordinary create.');
  t.diagnostic('METADATA_UPSERT_NATIVE_REFUSAL ' + JSON.stringify({
    code: refusal?.code, sqliteCode: refusal?.details?.sqliteCode, message: refusal?.message,
  }));
  assert.equal(refusal?.code, 'BACKEND_ERROR');
  assert.ok(Number.isSafeInteger(refusal.details?.sqliteCode), 'Retain the actual native SQLite error code.');
  assert.equal(refusal.details.sqliteCode & 255, 19, 'RAISE(ABORT) must report a native constraint error.');
  assert.equal(installed, false);

  const afterRefusal = domainState(f);
  assert.deepEqual(afterRefusal, before, 'The failed ledger write must roll back the complete domain.');
  assert.equal(f.reader.call('getTask', { taskId: target.id }).task, null);
  assert.equal(afterRefusal.receipts.some(entry => entry.requestId === context.requestId), false);
  assert.equal(afterRefusal.requestEvents.some(entry => entry.requestId === context.requestId), false);

  const committed = f.writer.createTask(target, context, options);
  const afterCommit = domainState(f);
  assertSingleCreate(before, afterCommit, committed, target, context.requestId);
  const replayed = f.writer.createTask(target, context, options);
  assert.equal(replayed.replayed, true);
  assert.deepEqual(replayed.result, committed.result);
  assert.deepEqual(domainState(f), afterCommit, 'An exact retry must not advance the domain again.');
  f.complete();
});
