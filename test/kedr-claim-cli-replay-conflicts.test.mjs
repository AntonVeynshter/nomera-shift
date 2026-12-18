import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';

// Companion guards for explicit-false claim replay through the real CLI.
// Every original request is an ordinary native claim with prepare: false.
// No Store, context, clock or response mocks; process.env is untouched.
const A = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Claim conflict actor A' };
const B = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Claim conflict actor B' };
const LATER_TEXT = 'A later real holder comment advances the claimed task revision.';
const clone = value => structuredClone(value);

// Bind captured original operands to the native receipt without retaining a request body.
function originalDigest(profile, operation, targetId, input, context) {
  return createHash('sha256').update(canonicalJSON({
    projectId: profile.projectId, operation, targetId, actor: { ...context.actor, role: null },
    expectedRevision: context.expectedRevision, assignmentId: context.assignmentId,
    assignmentGeneration: context.assignmentGeneration, input,
  })).digest('hex');
}

function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'kedr-claim-cli-conflicts-')));
  let store;
  t.after(() => {
    const errors = [];
    try { if (store) store.close(); } catch (error) { errors.push(error); }
    try { fs.rmSync(root, { recursive: true, force: true }); }
    catch (error) { errors.push(error); }
    t.diagnostic(JSON.stringify({ fixtureCleanup: errors.length === 0, rootRemoved: !fs.existsSync(root) }));
    if (errors.length) throw new AggregateError(errors, 'Owned claim conflict cleanup failed.');
  });
  const profile = initializeProject(root, { id: 'kedr-claim-cli-conflicts' });
  const settings = taskStoreOptions(profile);
  const relativeDb = path.relative(root, settings.dbPath);
  assert.ok(path.isAbsolute(settings.dbPath) && relativeDb &&
    !path.isAbsolute(relativeDb) && !relativeDb.split(path.sep).includes('..'),
  'The actual SQLite authority must belong to this private fixture.');
  store = openStore({ ...settings, initialize: true });
  const knownRequestIds = [];
  const freshTask = (result, id) => {
    assert.deepEqual(result.target, { kind: 'task', id });
    const task = store.getTask(id);
    assert.equal(task.revision, result.revision);
    return task;
  };
  const create = id => {
    const createRequestId = randomUUID();
    knownRequestIds.push(createRequestId);
    return freshTask(store.createTask({
      id, title: id, role: null, acceptance: 'Inspect only this private conflict fixture.',
    }, { actor: A, requestId: createRequestId }), id);
  };
  const task = create('original-claim-task');
  const otherTask = create('other-existing-task');
  assert.equal(task.role, null);
  assert.equal(task.state, 'open');
  assert.equal(task.revision, 1);
  assert.equal(task.assignment, null);
  assert.equal(task.assignmentGeneration, 0);

  const requestId = randomUUID();
  knownRequestIds.push(requestId);
  const originalInput = { prepare: false };
  const originalContext = {
    actor: A, requestId, expectedRevision: task.revision,
    assignmentId: null, assignmentGeneration: task.assignmentGeneration,
  };
  const expectedDigest = originalDigest(profile, 'claim', task.id, originalInput, originalContext);
  const original = store.claimTask(task.id, originalInput, originalContext);
  const originalTask = freshTask(original, task.id);
  const receipt = clone(store.getRequest(requestId));
  assert.equal(receipt.operation, 'claim');
  assert.equal(receipt.digest, expectedDigest);
  assert.deepEqual(receipt.result, original);
  assert.deepEqual(originalInput, { prepare: false });
  assert.equal(Object.hasOwn(originalInput, 'prepare'), true);
  assert.equal(originalContext.expectedRevision, 1);
  assert.equal(originalContext.assignmentId, null);
  assert.equal(originalContext.assignmentGeneration, 0);
  assert.equal(originalTask.state, 'in_progress');
  assert.equal(originalTask.revision, 2);
  assert.ok(originalTask.assignment?.id);
  assert.equal(originalTask.assignment.holder.sessionUuid, A.sessionUuid);
  assert.equal(originalTask.assignment.holder.name, A.name);
  assert.notEqual(originalTask.assignment.preparation, true);
  assert.equal(originalTask.assignmentGeneration, 1);

  const laterRequestId = randomUUID();
  knownRequestIds.push(laterRequestId);
  const laterInput = { text: LATER_TEXT, kind: 'note' };
  const laterContext = {
    actor: A, requestId: laterRequestId, expectedRevision: originalTask.revision,
    assignmentId: originalTask.assignment.id,
    assignmentGeneration: originalTask.assignmentGeneration,
  };
  const laterDigest = originalDigest(profile, 'comment', task.id, laterInput, laterContext);
  const laterResult = store.commentTask(task.id, laterInput, laterContext);
  const later = freshTask(laterResult, task.id);
  const laterReceipt = store.getRequest(laterRequestId);
  assert.equal(laterReceipt.digest, laterDigest);
  assert.deepEqual(laterReceipt.result, laterResult);
  assert.equal(laterContext.assignmentId, originalTask.assignment.id);
  assert.equal(laterContext.assignmentGeneration, originalTask.assignmentGeneration);
  assert.equal(later.revision, originalTask.revision + 1);
  assert.equal(later.comments.length, 1);
  assert.equal(later.comments[0].text, LATER_TEXT);
  assert.deepEqual(store.getRequest(requestId), receipt);
  return {
    root, store, taskId: task.id, otherTaskId: otherTask.id,
    taskIds: [task.id, otherTask.id], requestId, receipt, knownRequestIds, originalInput, originalContext,
    assignmentId: originalTask.assignment.id,
  };
}

function capture(f) {
  return {
    tasks: f.taskIds.map(id => clone(f.store.getTask(id))),
    events: clone(f.store.events({ limit: 1000 }).items),
    receipts: f.knownRequestIds.map(requestId => ({
      requestId, value: clone(f.store.getRequest(requestId)),
    })),
  };
}

const cases = [
  { name: 'changed prepare switch', flags: () => ['--prepare'] },
  { name: 'changed actor', actor: B },
  { name: 'other existing target', otherTask: true },
  { name: 'explicit revision 2 instead of original 1', flags: () => ['--revision', '2'] },
  { name: 'explicit assigned ID instead of original null', flags: f => ['--assignment', f.assignmentId] },
  { name: 'explicit generation 1 instead of original 0', flags: () => ['--generation', '1'] },
];

for (const scenario of cases) {
  test('explicit-false claim CLI replay refuses ' + scenario.name,
    { timeout: 15000, concurrency: false }, async t => {
      const f = fixture(t);
      const before = capture(f);
      for (const known of before.receipts) {
        assert.equal(known.value?.requestId, known.requestId);
        assert.match(known.value?.digest ?? '', /^[a-f0-9]{64}$/);
        assert.equal(known.value?.result?.requestId, known.requestId);
      }
      const actor = scenario.actor ?? A;
      const targetId = scenario.otherTask ? f.otherTaskId : f.taskId;
      const changedFlags = scenario.flags?.(f) ?? [];
      // Only the named operand changes; every omitted fence must come from the
      // original claim evidence rather than the later current task revision.
      const cli = await runCLI([
        'task', 'claim', targetId, '--project', f.root,
        '--agent-id', actor.sessionUuid, '--agent', actor.name,
        '--request-id', f.requestId, ...changedFlags,
      ], { cwd: f.root, env: {} });
      const after = capture(f);
      let value = null, parseError;
      try { value = JSON.parse(cli.output); } catch (error) { parseError = error; }
      t.diagnostic(JSON.stringify({
        scenario: scenario.name, targetId, actorSessionUuid: actor.sessionUuid, changedFlags,
        submittedPreparePresent: Object.hasOwn(f.originalInput, 'prepare'),
        submittedPrepare: f.originalInput.prepare,
        originalExpectedRevision: f.originalContext.expectedRevision,
        originalAssignmentId: f.originalContext.assignmentId,
        originalAssignmentGeneration: f.originalContext.assignmentGeneration,
        originalEventSeq: f.receipt.result.eventSeq,
        currentTaskRevisions: after.tasks.map(task => ({ id: task.id, revision: task.revision })),
        knownReceipts: after.receipts.length, cliExitCode: cli.exitCode,
        cliOk: value?.ok ?? null, cliResultCode: value?.error?.code ?? null,
        cliReplayed: value?.replayed ?? null, cliEventSeq: value?.eventSeq ?? null,
        cliParseError: parseError?.message ?? null,
        ...(parseError ? { cliOutput: cli.output } : {}),
      }));

      // Verify both full task cards, every event and all four complete short receipts
      // before asserting the expected conflict response.
      assert.deepEqual(after.tasks, before.tasks, 'Both existing tasks must remain unchanged.');
      assert.deepEqual(after.events, before.events, 'A conflicting replay must not create an event.');
      assert.deepEqual(after.receipts, before.receipts,
        'Preserve every known durable short receipt and its original result.');
      assert.ifError(parseError);
      assert.notEqual(cli.exitCode, 0, cli.output);
      assert.equal(value.ok, false, cli.output);
      assert.equal(value.error?.code, 'REQUEST_ID_CONFLICT', cli.output);
    });
}
