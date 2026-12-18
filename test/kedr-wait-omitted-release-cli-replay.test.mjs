import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';

// Real native metadata-only wait -> CLI replay. Both first inputs omit
// inspection; no launcher, verifier, SDK, clock change or environment mutation.
const ACTOR = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Wait replay caller' };
const RUN_ID = 'fixture-wait-run';
const NEXT_ACTION = 'Inspect the retained fixture operation.';
const LATER_TEXT = 'A later real holder comment advances the waiting task revision.';
const clone = value => structuredClone(value);

function currentTask(store, receipt) {
  assert.equal(Object.hasOwn(receipt, 'task'), false);
  assert.equal(Object.hasOwn(receipt, 'request'), false);
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

function assertReceiptIntent(receipt, projectId, operation, targetId, input, context) {
  const original = { projectId, operation, targetId,
    actor: { ...context.actor, role: context.actor.role ?? null },
    expectedRevision: context.expectedRevision ?? null,
    assignmentId: context.assignmentId ?? null,
    ...(Object.hasOwn(context, 'assignmentGeneration')
      ? { assignmentGeneration: context.assignmentGeneration } : {}), input };
  const digest = createHash('sha256').update(canonicalJSON(original)).digest('hex');
  assert.equal(Object.hasOwn(receipt, 'request'), false);
  assert.equal(Object.hasOwn(receipt.result, 'task'), false);
  assert.equal(receipt.digest, digest);
  assert.equal(receipt.result.digest, digest);
  assert.equal(receipt.result.requestId, context.requestId);
  assert.equal(receipt.result.projectId, projectId);
  assert.equal(receipt.result.actorId, context.actor.sessionUuid);
  assert.equal(receipt.result.operation, operation);
  assert.deepEqual(receipt.result.target, { kind: 'task', id: targetId });
}

function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'kedr-wait-cli-replay-')));
  let store;
  t.after(() => {
    const errors = [];
    try { if (store) store.close(); } catch (error) { errors.push(error); }
    try { fs.rmSync(root, { recursive: true, force: true }); }
    catch (error) { errors.push(error); }
    t.diagnostic(JSON.stringify({ fixtureCleanup: errors.length === 0, rootRemoved: !fs.existsSync(root) }));
    if (errors.length) throw new AggregateError(errors, 'Owned wait replay fixture cleanup failed.');
  });
  const profile = initializeProject(root, { id: 'kedr-wait-cli-replay' });
  const settings = taskStoreOptions(profile);
  const relativeDb = path.relative(root, settings.dbPath);
  assert.ok(path.isAbsolute(settings.dbPath) && relativeDb &&
    !path.isAbsolute(relativeDb) && !relativeDb.split(path.sep).includes('..'),
  'The actual SQLite authority must belong to this private fixture.');
  store = openStore({ ...settings, initialize: true });
  const createRequestId = randomUUID();
  const created = currentTask(store, store.createTask({
    id: 'wait-replay-task', title: 'Retain one original metadata-only wait',
    role: null, acceptance: 'Inspect only this private historical replay fixture.',
  }, { actor: ACTOR, requestId: createRequestId }));
  assert.equal(created.role, null);
  assert.equal(created.resource, null);
  assert.equal(created.state, 'open');
  assert.equal(created.assignment, null);
  assert.equal(created.assignmentGeneration, 0);
  assert.equal(created.run, null);
  const claimRequestId = randomUUID();
  const task = currentTask(store, store.claimTask(created.id, {}, {
    actor: ACTOR, requestId: claimRequestId, expectedRevision: created.revision,
    assignmentId: null, assignmentGeneration: created.assignmentGeneration,
  }));
  assert.equal(task.state, 'in_progress');
  assert.equal(task.assignment.holder.sessionUuid, ACTOR.sessionUuid);
  assert.equal(task.assignment.holder.name, ACTOR.name);
  assert.equal(task.assignmentGeneration, created.assignmentGeneration + 1);
  assert.equal(task.assignment.generation, task.assignmentGeneration);
  assert.ok(Date.parse(task.assignment.expiresAt) > Date.now(), 'The fixture owns a live assignment.');
  return { root, store, task, projectId: profile.projectId, createRequestId, claimRequestId };
}

function capture(f, requestIds) {
  return {
    task: clone(f.store.getTask(f.task.id)),
    events: clone(f.store.events({ limit: 1000 }).items),
    receipts: requestIds.map(requestId => ({ requestId, value: clone(f.store.getRequest(requestId)) })),
  };
}

function assertUnchanged(after, before, caller) {
  assert.deepEqual(after.task, before.task, caller + ': retain the full current task and live assignment.');
  assert.deepEqual(after.events, before.events, caller + ': create no new domain event.');
  assert.deepEqual(after.receipts, before.receipts,
    caller + ': preserve all four actual short receipts and their original digests/results.');
}

for (const explicitFalse of [false, true]) {
  test('native wait to CLI historical replay / ' +
    (explicitFalse ? 'explicit false control' : 'omitted release'),
  { timeout: 15000, concurrency: false }, async t => {
    const f = fixture(t);
    const requestId = randomUUID();
    const input = {
      run: { runId: RUN_ID }, nextAction: NEXT_ACTION,
      ...(explicitFalse ? { release: false } : {}),
    };
    const context = {
      actor: ACTOR, requestId, expectedRevision: f.task.revision,
      assignmentId: f.task.assignment.id, assignmentGeneration: f.task.assignmentGeneration,
    };
    const originalInput = clone(input), originalContext = clone(context);
    const beforeWait = capture(f, [f.createRequestId, f.claimRequestId]);
    assert.equal(f.store.getRequest(requestId), null);

    // This actual Store transition links uninspected metadata; it starts no run.
    const first = f.store.waitTask(f.task.id, input, context, { includeOutcome: true });
    assert.equal(first.replayed, false);
    assert.equal(first.result.requestId, requestId);
    assert.deepEqual(input, originalInput);
    assert.deepEqual(context, originalContext);
    const receipt = clone(f.store.getRequest(requestId));
    assert.equal(receipt.operation, 'wait');
    assertReceiptIntent(receipt, f.projectId, 'wait', f.task.id, originalInput, originalContext);
    assert.deepEqual(Object.keys(originalInput).sort(),
      explicitFalse ? ['nextAction', 'release', 'run'] : ['nextAction', 'run']);
    assert.equal(Object.hasOwn(originalInput, 'release'), explicitFalse);
    assert.equal(Object.hasOwn(originalInput, 'inspection'), false);
    assert.deepEqual(originalInput.run, { runId: RUN_ID });
    assert.equal(originalContext.expectedRevision, f.task.revision);
    assert.equal(originalContext.assignmentId, f.task.assignment.id);
    assert.equal(originalContext.assignmentGeneration, f.task.assignmentGeneration);
    assert.deepEqual(first.result, receipt.result);
    const afterWait = clone(f.store.getTask(f.task.id));
    assert.equal(afterWait.state, 'waiting');
    assert.equal(afterWait.nextAction, NEXT_ACTION);
    assert.equal(afterWait.run.runId, RUN_ID);
    assert.equal(afterWait.run.state, 'uninspected');
    assert.equal(afterWait.run.inspection, null);
    assert.deepEqual(afterWait.assignment, f.task.assignment);
    assert.equal(afterWait.assignmentGeneration, f.task.assignmentGeneration);
    assert.ok(Date.parse(afterWait.assignment.expiresAt) > Date.now(), 'Wait retains the live holder.');
    assert.equal(afterWait.revision, f.task.revision + 1);
    assert.equal(afterWait.revision, receipt.result.revision);
    assert.equal(f.store.events({ limit: 1000 }).items.length, beforeWait.events.length + 1);
    for (const known of beforeWait.receipts)
      assert.deepEqual(f.store.getRequest(known.requestId), known.value);

    // Advance the current task with a real holder comment and original operands.
    const laterRequestId = randomUUID();
    const laterInput = { text: LATER_TEXT, kind: 'note' };
    const laterContext = {
      actor: ACTOR, requestId: laterRequestId, expectedRevision: afterWait.revision,
      assignmentId: afterWait.assignment.id, assignmentGeneration: afterWait.assignmentGeneration,
    };
    f.store.commentTask(f.task.id, laterInput, laterContext);
    const laterReceipt = clone(f.store.getRequest(laterRequestId));
    const laterTask = clone(f.store.getTask(f.task.id));
    assertReceiptIntent(laterReceipt, f.projectId, 'comment', f.task.id, laterInput, laterContext);
    assert.equal(laterContext.assignmentId, afterWait.assignment.id);
    assert.equal(laterContext.assignmentGeneration, afterWait.assignmentGeneration);
    assert.equal(laterTask.revision, afterWait.revision + 1);
    assert.equal(laterTask.comments.length, 1);
    assert.equal(laterTask.comments[0].text, LATER_TEXT);
    assert.deepEqual(laterTask.run, afterWait.run);
    assert.ok(laterReceipt.result.eventSeq > receipt.result.eventSeq);
    assert.deepEqual(f.store.getRequest(requestId), receipt);
    const knownRequestIds = [f.createRequestId, f.claimRequestId, requestId, laterRequestId];
    const stable = capture(f, knownRequestIds);
    for (const known of stable.receipts) {
      assert.ok(known.value?.result?.target);
      assert.equal(Object.hasOwn(known.value, 'request'), false);
    }

    // Positive control: replay exact original input and fences, not current ones.
    const nativeReplay = f.store.waitTask(f.task.id, clone(originalInput), clone(originalContext),
      { includeOutcome: true });
    assertUnchanged(capture(f, knownRequestIds), stable, 'Original native Store replay');
    assert.equal(nativeReplay.replayed, true);
    assert.deepEqual(nativeReplay.result, receipt.result);

    // Same public run/next; no release/receipt/revision/assignment/generation flags.
    const cli = await runCLI([
      'task', 'wait', f.task.id, '--project', f.root,
      '--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name,
      '--request-id', requestId, '--run', RUN_ID, '--next', NEXT_ACTION,
    ], { cwd: f.root, env: {} });
    const afterCli = capture(f, knownRequestIds);
    let value = null, parseError;
    try { value = JSON.parse(cli.output); } catch (error) { parseError = error; }
    t.diagnostic(JSON.stringify({
      explicitFalse, inputReleasePresent: Object.hasOwn(originalInput, 'release'),
      originalRelease: originalInput.release ?? null,
      originalInspectionPresent: Object.hasOwn(originalInput, 'inspection'),
      nativeReplayReplayed: nativeReplay.replayed,
      cliExitCode: cli.exitCode, cliOk: value?.ok ?? null,
      cliResultCode: value?.error?.code ?? (value?.ok ? 'OK' : 'NO_ERROR_CODE'),
      cliReplayed: value?.replayed ?? null, originalEventSeq: receipt.result.eventSeq,
      cliEventSeq: value?.eventSeq ?? null, originalExpectedRevision: originalContext.expectedRevision,
      originalTaskRevision: receipt.result.revision, currentTaskRevision: afterCli.task.revision,
      cliTaskRevision: value?.revision ?? null, currentRunState: afterCli.task.run.state,
      currentInspectionIsNull: afterCli.task.run.inspection === null,
      retainedAssignmentId: afterCli.task.assignment?.id ?? null,
      assignmentGeneration: afterCli.task.assignmentGeneration, knownReceipts: afterCli.receipts.length,
      cliParseError: parseError?.message ?? null,
      ...(parseError ? { cliOutput: cli.output } : {}),
    }));
    assertUnchanged(afterCli, stable, 'Cross-caller CLI replay');
    assert.ifError(parseError);
    assert.equal(cli.exitCode, 0, cli.output);
    assert.equal(value.ok, true, cli.output);
    assert.equal(value.replayed, true, cli.output);
    assert.equal(value.requestId, requestId);
    assert.equal(value.eventSeq, receipt.result.eventSeq);
    assert.equal(value.target.id, receipt.result.target.id);
    assert.equal(value.revision, receipt.result.revision);
    assert.equal(value.digest, receipt.digest);
    assert.deepEqual(value.result, receipt.result.result);
  });
}
