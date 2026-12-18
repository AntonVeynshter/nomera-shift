import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';

// The actor equality check includes the null role added by the store.
// Real Store -> exact native replay -> real CLI; no operation is replaced.
const ACTOR = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Native replay caller' };
const CANONICAL_ACTOR = { ...ACTOR, role: null };
const COMMENT = '  Preserve this original native comment and receipt.  ';
const LATER = 'A later real holder comment advances the current task.';
const clone = value => structuredClone(value);

function fixture(t, kind) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'kedr-native-' + kind + '-replay-')));
  let store;
  t.after(() => {
    const errors = [];
    try { if (store) store.close(); } catch (error) { errors.push(error); }
    try { fs.rmSync(root, { recursive: true, force: true }); }
    catch (error) { errors.push(error); }
    t.diagnostic(JSON.stringify({ fixtureCleanup: errors.length === 0, rootRemoved: !fs.existsSync(root) }));
    if (errors.length) throw new AggregateError(errors, 'Owned native replay fixture cleanup failed.');
  });
  const profile = initializeProject(root, { id: 'kedr-native-' + kind + '-replay' });
  const settings = taskStoreOptions(profile);
  const relativeDb = path.relative(root, settings.dbPath);
  assert.ok(path.isAbsolute(settings.dbPath) && relativeDb &&
    !path.isAbsolute(relativeDb) && !relativeDb.split(path.sep).includes('..'),
  'The actual SQLite authority belongs to this private fixture.');
  store = openStore({ ...settings, initialize: true });
  const createRequestId = randomUUID();
  const created = store.createTask({
    id: 'native-replay-task', title: 'Retain one original native ' + kind,
    role: null, acceptance: 'Inspect only this private native caller replay fixture.',
  }, { actor: ACTOR, requestId: createRequestId });
  assert.deepEqual(created.target, { kind: 'task', id: 'native-replay-task' });
  const task = store.getTask(created.target.id);
  assert.equal(task.revision, created.revision);
  assert.equal(task.role, null);
  assert.equal(task.resource, null);
  assert.equal(task.state, 'open');
  assert.equal(task.revision, 1);
  assert.equal(task.assignment, null);
  assert.equal(task.assignmentGeneration, 0);
  return { root, store, task, createRequestId, projectId: settings.projectId };
}

function capture(f, requestIds) {
  return {
    task: clone(f.store.getTask(f.task.id)),
    events: clone(f.store.events({ limit: 1000 }).items),
    receipts: requestIds.map(requestId => ({ requestId, value: clone(f.store.getRequest(requestId)) })),
  };
}

function assertUnchanged(after, before, caller) {
  assert.deepEqual(after.task, before.task, caller + ': preserve the complete current task.');
  assert.deepEqual(after.events, before.events, caller + ': create no domain event.');
  assert.deepEqual(after.receipts, before.receipts,
    caller + ': preserve every durable short receipt and its historical result.');
}

function assertOriginalRequest(f, receipt, operation, input, context) {
  assert.ok(receipt?.digest && receipt?.result?.target);
  assert.equal(receipt.operation, operation);
  assert.equal(receipt.requestId, context.requestId);
  // Original operands were captured before dispatch, including omitted fields.
  const original = {
    projectId: f.projectId, operation, targetId: f.task.id, actor: clone(CANONICAL_ACTOR),
    expectedRevision: context.expectedRevision,
    assignmentId: Object.hasOwn(context, 'assignmentId') ? context.assignmentId : null,
    ...(Object.hasOwn(context, 'assignmentGeneration') ? { assignmentGeneration: context.assignmentGeneration } : {}),
    input: clone(input),
  };
  const digest = createHash('sha256').update(canonicalJSON(original)).digest('hex');
  assert.equal(receipt.digest, digest, 'The receipt binds the entire original input, actor, target and fence shape.');
  assert.equal(receipt.result.digest, digest);
  assert.deepEqual(receipt.result.target, { kind: 'task', id: f.task.id });
  assert.equal(receipt.result.requestId, context.requestId);
}

function assertCliReplay(cli, receipt) {
  const value = JSON.parse(cli.output);
  assert.equal(cli.exitCode, 0, cli.output);
  assert.equal(value.ok, true, cli.output);
  assert.equal(value.replayed, true, cli.output);
  assert.equal(value.requestId, receipt.result.requestId);
  assert.equal(value.eventSeq, receipt.result.eventSeq);
  assert.equal(value.taskId, receipt.result.target.id);
  assert.equal(value.revision, receipt.result.revision);
  assert.deepEqual(value.result, receipt.result.result);
  return value;
}

for (const explicitKind of [false, true]) {
  test('native comment to CLI historical replay / ' +
    (explicitKind ? 'explicit note control' : 'omitted kind'),
  { timeout: 15000, concurrency: false }, async t => {
    const f = fixture(t, 'comment');
    const requestId = randomUUID();
    const input = { text: COMMENT, ...(explicitKind ? { kind: 'note' } : {}) };
    const context = { actor: ACTOR, requestId, expectedRevision: f.task.revision };
    const originalInput = clone(input), originalContext = clone(context);
    const beforeFirst = capture(f, [f.createRequestId]);
    assert.equal(f.store.getRequest(requestId), null);

    const first = f.store.commentTask(f.task.id, input, context, { includeOutcome: true });
    assert.equal(first.replayed, false);
    assert.deepEqual(input, originalInput);
    assert.deepEqual(context, originalContext);
    const receipt = clone(f.store.getRequest(requestId));
    assertOriginalRequest(f, receipt, 'comment', originalInput, originalContext);
    assert.equal(Object.hasOwn(originalInput, 'kind'), explicitKind);
    assert.equal(Object.hasOwn(originalContext, 'assignmentGeneration'), false);
    assert.deepEqual(first.result, receipt.result);
    const afterFirst = clone(f.store.getTask(f.task.id));
    assert.equal(afterFirst.revision, f.task.revision + 1);
    assert.equal(afterFirst.comments.length, 1);
    assert.equal(afterFirst.comments[0].kind, 'note');
    assert.equal(afterFirst.comments[0].text, COMMENT);
    assert.deepEqual(afterFirst.comments[0].author, CANONICAL_ACTOR);
    assert.equal(afterFirst.assignment, null);
    assert.equal(afterFirst.assignmentGeneration, f.task.assignmentGeneration);
    assert.deepEqual(receipt.result.target, { kind: 'task', id: afterFirst.id });
    assert.equal(afterFirst.revision, receipt.result.revision);
    const eventsAfterFirst = clone(f.store.events({ limit: 1000 }).items);
    assert.equal(eventsAfterFirst.length, beforeFirst.events.length + 1);
    assert.deepEqual(eventsAfterFirst.slice(0, -1), beforeFirst.events);
    assert.deepEqual(f.store.getRequest(f.createRequestId), beforeFirst.receipts[0].value);

    const laterRequestId = randomUUID();
    f.store.commentTask(f.task.id, { text: LATER, kind: 'note' }, {
      actor: ACTOR, requestId: laterRequestId, expectedRevision: afterFirst.revision,
    });
    const laterReceipt = clone(f.store.getRequest(laterRequestId));
    const laterTask = clone(f.store.getTask(f.task.id));
    assert.equal(laterTask.revision, afterFirst.revision + 1);
    assert.equal(laterTask.comments.length, 2);
    assert.equal(laterTask.comments[1].text, LATER);
    assert.ok(laterReceipt.result.eventSeq > receipt.result.eventSeq);
    assert.deepEqual(f.store.getRequest(requestId), receipt);
    const knownIds = [f.createRequestId, requestId, laterRequestId];
    const stable = capture(f, knownIds);
    for (const known of stable.receipts) {
      assert.equal(known.value?.requestId, known.requestId);
      assert.match(known.value?.digest ?? '', /^[a-f0-9]{64}$/);
      assert.equal(known.value?.result?.requestId, known.requestId);
    }

    const nativeReplay = f.store.commentTask(f.task.id, clone(originalInput), clone(originalContext),
      { includeOutcome: true });
    assertUnchanged(capture(f, knownIds), stable, 'Exact original native comment replay');
    assert.equal(nativeReplay.replayed, true);
    assert.deepEqual(nativeReplay.result, receipt.result);

    // No question switch or explicit fences: use original evidence, not the later task.
    const cli = await runCLI([
      'task', 'comment', f.task.id, '--project', f.root,
      '--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name,
      '--request-id', requestId, '--text', COMMENT,
    ], { cwd: f.root, env: {} });
    assertUnchanged(capture(f, knownIds), stable, 'Native-to-CLI comment replay');
    const value = assertCliReplay(cli, receipt);
    assert.deepEqual(input, originalInput);
    assert.deepEqual(context, originalContext);
    t.diagnostic(JSON.stringify({ nativeVariant: true, explicitKind,
      submittedKindPresent: Object.hasOwn(originalInput, 'kind'),
      originalExpectedRevision: originalContext.expectedRevision,
      originalGenerationPresent: Object.hasOwn(originalContext, 'assignmentGeneration'),
      originalEventSeq: receipt.result.eventSeq, cliEventSeq: value.eventSeq,
      currentTaskRevision: stable.task.revision, cliTaskRevision: value.revision }));
  });
}
