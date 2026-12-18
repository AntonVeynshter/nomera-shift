import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';

// Native Store to CLI replay with an explicit false flag.
// See test/kedr-claim-explicit-false-cli-replay.test.mjs.
// Retain the real original claim, later comment, complete state/event/receipt
// checks and cross-caller historical CLI replay assertions.
const ACTOR = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Claim replay caller' };
const LATER_TEXT = 'A later real Store comment advances the claimed task revision.';
const clone = value => structuredClone(value);

function originalDigest(projectId, operation, targetId, input, context) {
  return createHash('sha256').update(canonicalJSON({
    projectId, operation, targetId, actor: { ...context.actor, role: null },
    expectedRevision: context.expectedRevision, assignmentId: context.assignmentId,
    assignmentGeneration: context.assignmentGeneration, input,
  })).digest('hex');
}

function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'kedr-claim-native-cli-replay-')));
  let store;
  t.after(() => {
    const errors = [];
    try { if (store) store.close(); } catch (error) { errors.push(error); }
    try { fs.rmSync(root, { recursive: true, force: true }); }
    catch (error) { errors.push(error); }
    t.diagnostic(JSON.stringify({ fixtureCleanup: errors.length === 0, rootRemoved: !fs.existsSync(root) }));
    if (errors.length) throw new AggregateError(errors, 'Owned claim replay fixture cleanup failed.');
  });
  const profile = initializeProject(root, { id: 'kedr-claim-cli-replay' });
  const settings = taskStoreOptions(profile);
  const relativeDb = path.relative(root, settings.dbPath);
  assert.ok(path.isAbsolute(settings.dbPath) && relativeDb &&
    !path.isAbsolute(relativeDb) && !relativeDb.split(path.sep).includes('..'),
  'The actual SQLite authority must belong to this private fixture.');
  store = openStore({ ...settings, initialize: true });
  const createRequestId = randomUUID();
  const created = store.createTask({
    id: 'claim-replay-task', title: 'Retain one original ordinary claim',
    role: null, acceptance: 'Inspect only this private caller replay fixture.',
  }, { actor: ACTOR, requestId: createRequestId });
  assert.deepEqual(created.target, { kind: 'task', id: 'claim-replay-task' });
  const task = store.getTask(created.target.id);
  assert.equal(task.revision, created.revision);
  assert.equal(task.role, null);
  assert.equal(task.state, 'open');
  assert.equal(task.assignment, null);
  assert.equal(task.assignmentGeneration, 0);
  return { root, projectId: profile.projectId, store, task, createRequestId };
}

function capture(f, requestIds) {
  return {
    task: clone(f.store.getTask(f.task.id)),
    events: clone(f.store.events({ limit: 1000 }).items),
    receipts: requestIds.map(requestId => ({ requestId, value: clone(f.store.getRequest(requestId)) })),
  };
}

function assertUnchanged(after, before, caller) {
  assert.deepEqual(after.task, before.task, caller + ': no additional task effect or lease renewal.');
  assert.deepEqual(after.events, before.events, caller + ': no new domain event.');
  assert.deepEqual(after.receipts, before.receipts,
    caller + ': preserve every complete native receipt envelope and original short result.');
}

for (const explicitFalse of [true, false]) {
  test('native claim to CLI historical replay / ' +
    (explicitFalse ? 'explicit false' : 'omitted prepare control'),
  { timeout: 15000, concurrency: false }, async t => {
    const f = fixture(t);
    const requestId = randomUUID();
    const input = explicitFalse ? { prepare: false } : {};
    const context = {
      actor: ACTOR, requestId, expectedRevision: f.task.revision,
      assignmentId: null, assignmentGeneration: f.task.assignmentGeneration,
    };
    const originalInput = clone(input), originalContext = clone(context);
    const expectedClaimDigest = originalDigest(f.projectId, 'claim', f.task.id, originalInput, originalContext);
    const beforeFirst = capture(f, [f.createRequestId]);
    assert.equal(f.store.getRequest(requestId), null);

    const first = f.store.claimTask(f.task.id, input, context, { includeOutcome: true });
    assert.equal(first.replayed, false);
    assert.equal(first.result.requestId, requestId);
    assert.deepEqual(input, originalInput);
    assert.deepEqual(context, originalContext);
    const receipt = clone(f.store.getRequest(requestId));
    assert.deepEqual(receipt?.result?.target, { kind: 'task', id: f.task.id });
    assert.equal(receipt.operation, 'claim');
    assert.equal(receipt.digest, expectedClaimDigest, 'Native receipt binds the captured original operands.');
    assert.deepEqual(originalInput, explicitFalse ? { prepare: false } : {});
    assert.equal(Object.hasOwn(originalInput, 'prepare'), explicitFalse);
    assert.equal(originalContext.expectedRevision, f.task.revision);
    assert.equal(originalContext.assignmentId, null);
    assert.equal(originalContext.assignmentGeneration, f.task.assignmentGeneration);
    assert.deepEqual(first.result, receipt.result);
    const afterFirst = clone(f.store.getTask(f.task.id));
    assert.equal(afterFirst.state, 'in_progress');
    assert.equal(afterFirst.role, null);
    assert.ok(afterFirst.assignment?.id);
    assert.equal(afterFirst.assignment.holder.sessionUuid, ACTOR.sessionUuid);
    assert.equal(afterFirst.assignment.holder.name, ACTOR.name);
    assert.notEqual(afterFirst.assignment.preparation, true);
    assert.equal(afterFirst.assignmentGeneration, f.task.assignmentGeneration + 1);
    assert.equal(afterFirst.assignment.generation, afterFirst.assignmentGeneration);
    assert.equal(afterFirst.revision, f.task.revision + 1);
    assert.equal(afterFirst.revision, receipt.result.revision);
    assert.equal(f.store.events({ limit: 1000 }).items.length, beforeFirst.events.length + 1);
    assert.deepEqual(f.store.getRequest(f.createRequestId), beforeFirst.receipts[0].value);

    // A legitimate holder comment advances the current task without replacing
    // the claim receipt. The generation comes from the task, not a guess.
    const laterRequestId = randomUUID();
    const laterInput = { text: LATER_TEXT, kind: 'note' };
    const laterContext = {
      actor: ACTOR, requestId: laterRequestId, expectedRevision: afterFirst.revision,
      assignmentId: afterFirst.assignment.id, assignmentGeneration: afterFirst.assignmentGeneration,
    };
    const expectedLaterDigest = originalDigest(f.projectId, 'comment', f.task.id, laterInput, laterContext);
    const laterResult = f.store.commentTask(f.task.id, laterInput, laterContext);
    const laterReceipt = clone(f.store.getRequest(laterRequestId));
    const laterTask = clone(f.store.getTask(f.task.id));
    assert.equal(laterReceipt.digest, expectedLaterDigest);
    assert.deepEqual(laterReceipt.result, laterResult);
    assert.equal(laterContext.assignmentId, afterFirst.assignment.id);
    assert.equal(laterContext.assignmentGeneration, afterFirst.assignmentGeneration);
    assert.equal(laterTask.revision, afterFirst.revision + 1);
    assert.equal(laterTask.comments.length, 1);
    assert.equal(laterTask.comments[0].text, LATER_TEXT);
    assert.ok(laterReceipt.result.eventSeq > receipt.result.eventSeq);
    assert.deepEqual(f.store.getRequest(requestId), receipt);
    const knownRequestIds = [f.createRequestId, requestId, laterRequestId];
    const stable = capture(f, knownRequestIds);
    for (const known of stable.receipts) {
      assert.match(known.value?.digest, /^[0-9a-f]{64}$/);
      assert.deepEqual(known.value?.result?.target, { kind: 'task', id: f.task.id });
    }

    // Exact native replay remains a positive control after the later revision.
    const sameCaller = f.store.claimTask(f.task.id, clone(originalInput), clone(originalContext),
      { includeOutcome: true });
    assertUnchanged(capture(f, knownRequestIds), stable, 'Original native Store replay');
    assert.equal(sameCaller.replayed, true);
    assert.deepEqual(sameCaller.result, receipt.result);
    assert.deepEqual(sameCaller.result, first.result);
    assert.deepEqual(input, originalInput);
    assert.deepEqual(context, originalContext);

    // Same actor and request, without --prepare or any explicit fence flags:
    // contextFor must recover historical fences from the immutable original event.
    const cli = await runCLI([
      'task', 'claim', f.task.id, '--project', f.root,
      '--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name,
      '--request-id', requestId,
    ], { cwd: f.root, env: {} });
    const afterCli = capture(f, knownRequestIds);
    let value = null, parseError;
    try { value = JSON.parse(cli.output); } catch (error) { parseError = error; }
    t.diagnostic(JSON.stringify({
      origin: 'native', explicitFalse, inputPreparePresent: Object.hasOwn(originalInput, 'prepare'),
      boundPreparePresent: Object.hasOwn(originalInput, 'prepare'),
      boundPrepare: originalInput.prepare ?? null, receiptDigestBound: receipt.digest === expectedClaimDigest,
      cliExitCode: cli.exitCode, cliOk: value?.ok ?? null,
      cliResultCode: value?.error?.code ?? (value?.ok ? 'OK' : 'NO_ERROR_CODE'),
      cliReplayed: value?.replayed ?? null, originalEventSeq: receipt.result.eventSeq,
      nativeReplayEventSeq: sameCaller.result.eventSeq, cliEventSeq: value?.eventSeq ?? null,
      originalExpectedRevision: originalContext.expectedRevision,
      originalTaskRevision: receipt.result.revision, currentTaskRevision: afterCli.task.revision,
      cliTaskRevision: value?.revision ?? null, knownReceipts: afterCli.receipts.length,
      cliParseError: parseError?.message ?? null,
      ...(parseError ? { cliOutput: cli.output } : {}),
    }));
    // Check the full current task, events and all three receipts before the
    // expected CLI success, including when the regression is still present.
    assertUnchanged(afterCli, stable, 'Cross-caller CLI replay');
    assert.ifError(parseError);
    assert.equal(cli.exitCode, 0, cli.output);
    assert.equal(value.ok, true, cli.output);
    assert.equal(value.replayed, true, cli.output);
    assert.equal(value.requestId, requestId);
    assert.equal(value.eventSeq, receipt.result.eventSeq);
    assert.equal(value.target.id, receipt.result.target.id);
    assert.equal(value.revision, receipt.result.revision);
    assert.deepEqual(Object.fromEntries(Object.keys(receipt.result).map(key => [key, value[key]])),
      receipt.result, 'The CLI returns every field of the original short claim receipt.');
  });
}
