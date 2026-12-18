import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, loadProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';

// Companion guards for historical wait replay through the real CLI.
// Only opaque, uninspected run metadata is linked; no run or inspection starts.
// Real SQLite and Store; no mocks, clock changes or process.env mutation.
const ACTOR = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Wait conflict caller' };
const RUN_ID = 'fixture-wait-run';
const OTHER_RUN_ID = 'fixture-other-wait-run';
const NEXT_ACTION = 'Inspect the retained fixture operation.';
const OTHER_NEXT_ACTION = 'Inspect a different intended follow-up operation.';
const RECEIPT_REF = 'receipt:fixture-wait-original';
const OTHER_RECEIPT_REF = 'receipt:fixture-wait-changed';
const LATER_TEXT = 'A later ordinary comment advances the waiting task revision.';
const clone = value => structuredClone(value);

// Bind original submitted operands before dispatch; never recover them from a later task.
function originalDigest(profile, operation, targetId, input, context) {
  return createHash('sha256').update(canonicalJSON({
    projectId: profile.projectId, operation, targetId, actor: { ...context.actor, role: null },
    expectedRevision: context.expectedRevision, assignmentId: context.assignmentId,
    assignmentGeneration: context.assignmentGeneration, input,
  })).digest('hex');
}

function fixture(t, scenario) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'kedr-wait-cli-conflicts-')));
  let store;
  t.after(() => {
    const errors = [];
    try { if (store) store.close(); } catch (error) { errors.push(error); }
    try { fs.rmSync(root, { recursive: true, force: true }); }
    catch (error) { errors.push(error); }
    t.diagnostic(JSON.stringify({ fixtureCleanup: errors.length === 0, rootRemoved: !fs.existsSync(root) }));
    if (errors.length) throw new AggregateError(errors, 'Owned wait conflict fixture cleanup failed.');
  });
  initializeProject(root, { id: 'kedr-wait-cli-conflicts' });
  if (scenario.originalRelease === true) {
    // Persist the legitimate grant in this fixture's own profile so both the
    // native Store and the real CLI read the same wait-release authority.
    const profilePath = path.join(root, '.nomera-shift', 'profile.json');
    const document = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
    document.policy = { ...document.policy, allowWaitRelease: true };
    fs.writeFileSync(profilePath, JSON.stringify(document, null, 2) + '\n');
  }
  const profile = loadProject(root);
  assert.equal(profile.policy.allowWaitRelease, scenario.originalRelease === true);
  const settings = taskStoreOptions(profile);
  const relativeDb = path.relative(root, settings.dbPath);
  assert.ok(path.isAbsolute(settings.dbPath) && relativeDb &&
    !path.isAbsolute(relativeDb) && !relativeDb.split(path.sep).includes('..'),
  'The actual SQLite authority must belong to this private fixture.');
  store = openStore({
    ...settings, initialize: true,
    authorize: request => request.action === 'wait_release'
      ? profile.policy?.allowWaitRelease === true
      : true,
  });
  const freshTask = (result, id) => {
    assert.deepEqual(result.target, { kind: 'task', id });
    const task = store.getTask(id);
    assert.equal(task.revision, result.revision);
    return task;
  };
  const createRequestId = randomUUID();
  const created = freshTask(store.createTask({
    id: 'wait-conflict-task', title: 'Retain one original metadata-only wait',
    role: null, acceptance: 'Inspect only this private historical wait conflict fixture.',
  }, { actor: ACTOR, requestId: createRequestId }), 'wait-conflict-task');
  assert.equal(created.role, null);
  assert.equal(created.resource, null);
  assert.equal(created.state, 'open');
  assert.equal(created.assignment, null);
  assert.equal(created.assignmentGeneration, 0);
  assert.equal(created.run, null);
  const claimRequestId = randomUUID();
  const claimed = freshTask(store.claimTask(created.id, {}, {
    actor: ACTOR, requestId: claimRequestId, expectedRevision: created.revision,
    assignmentId: null, assignmentGeneration: created.assignmentGeneration,
  }), created.id);
  assert.equal(claimed.state, 'in_progress');
  assert.equal(claimed.assignment.holder.sessionUuid, ACTOR.sessionUuid);
  assert.equal(claimed.assignment.holder.name, ACTOR.name);
  assert.equal(claimed.assignmentGeneration, created.assignmentGeneration + 1);
  assert.equal(claimed.assignment.generation, claimed.assignmentGeneration);
  assert.ok(Date.parse(claimed.assignment.expiresAt) > Date.now(), 'The first wait has a live holder.');

  const requestId = randomUUID();
  const input = {
    run: { runId: RUN_ID, ...(scenario.changedReceipt ? { receiptRef: RECEIPT_REF } : {}) },
    nextAction: NEXT_ACTION,
    ...(scenario.originalRelease === true ? { release: true } : {}),
  };
  const context = {
    actor: ACTOR, requestId, expectedRevision: claimed.revision,
    assignmentId: claimed.assignment.id, assignmentGeneration: claimed.assignmentGeneration,
  };
  const originalInput = clone(input), originalContext = clone(context);
  const expectedDigest = originalDigest(profile, 'wait', created.id, originalInput, originalContext);
  const first = store.waitTask(created.id, input, context, { includeOutcome: true });
  assert.equal(first.replayed, false);
  assert.deepEqual(input, originalInput);
  assert.deepEqual(context, originalContext);
  const receipt = clone(store.getRequest(requestId));
  assert.equal(receipt.operation, 'wait');
  assert.equal(receipt.digest, expectedDigest);
  assert.deepEqual(Object.keys(originalInput).sort(), scenario.originalRelease === true
    ? ['nextAction', 'release', 'run'] : ['nextAction', 'run']);
  assert.equal(Object.hasOwn(originalInput, 'release'), scenario.originalRelease === true);
  assert.equal(Object.hasOwn(originalInput, 'inspection'), false);
  assert.deepEqual(originalInput.run, input.run);
  assert.equal(originalContext.expectedRevision, claimed.revision);
  assert.equal(originalContext.assignmentId, claimed.assignment.id);
  assert.equal(originalContext.assignmentGeneration, claimed.assignmentGeneration);
  assert.deepEqual(first.result, receipt.result);
  const afterWait = clone(freshTask(first.result, created.id));
  assert.equal(afterWait.state, 'waiting');
  assert.equal(afterWait.nextAction, NEXT_ACTION);
  assert.equal(afterWait.run.runId, RUN_ID);
  assert.equal(afterWait.run.state, 'uninspected');
  assert.equal(afterWait.run.inspection, null);
  if (scenario.changedReceipt) assert.equal(afterWait.run.receiptRef, RECEIPT_REF);
  assert.equal(afterWait.revision, claimed.revision + 1);
  if (scenario.originalRelease === true) {
    assert.equal(afterWait.assignment, null);
    assert.equal(afterWait.assignmentGeneration, claimed.assignmentGeneration + 1);
  } else {
    assert.deepEqual(afterWait.assignment, claimed.assignment);
    assert.equal(afterWait.assignmentGeneration, claimed.assignmentGeneration);
    assert.ok(Date.parse(afterWait.assignment.expiresAt) > Date.now(), 'Omitted release retains the live holder.');
  }

  // Store comments require the current revision, not a current holder. After
  // release:true, use the actual null assignment and incremented generation.
  const laterRequestId = randomUUID();
  const laterInput = { text: LATER_TEXT, kind: 'note' };
  const laterContext = {
    actor: ACTOR, requestId: laterRequestId, expectedRevision: afterWait.revision,
    assignmentId: afterWait.assignment?.id ?? null,
    assignmentGeneration: afterWait.assignmentGeneration,
  };
  const laterDigest = originalDigest(profile, 'comment', created.id, laterInput, laterContext);
  const laterResult = store.commentTask(created.id, laterInput, laterContext);
  const laterReceipt = clone(store.getRequest(laterRequestId));
  const laterTask = clone(freshTask(laterResult, created.id));
  assert.equal(laterReceipt.digest, laterDigest);
  assert.deepEqual(laterReceipt.result, laterResult);
  assert.equal(laterContext.expectedRevision, afterWait.revision);
  assert.equal(laterContext.assignmentId, afterWait.assignment?.id ?? null);
  assert.equal(laterContext.assignmentGeneration, afterWait.assignmentGeneration);
  assert.equal(laterTask.revision, afterWait.revision + 1);
  assert.equal(laterTask.comments.length, 1);
  assert.equal(laterTask.comments[0].text, LATER_TEXT);
  assert.deepEqual(laterTask.run, afterWait.run);
  assert.deepEqual(laterTask.assignment, afterWait.assignment);
  assert.equal(laterTask.assignmentGeneration, afterWait.assignmentGeneration);
  assert.ok(laterReceipt.result.eventSeq > receipt.result.eventSeq);
  assert.deepEqual(store.getRequest(requestId), receipt);
  return {
    root, store, taskId: created.id, requestId, receipt, originalInput, originalContext,
    knownRequestIds: [createRequestId, claimRequestId, requestId, laterRequestId],
  };
}

function capture(f) {
  return {
    task: clone(f.store.getTask(f.taskId)),
    events: clone(f.store.events({ limit: 1000 }).items),
    receipts: f.knownRequestIds.map(requestId => ({
      requestId, value: clone(f.store.getRequest(requestId)),
    })),
  };
}

const cases = [
  { name: 'omitted release to explicit --release', flags: ['--release'] },
  { name: 'original release:true to omitted --release', originalRelease: true },
  { name: 'changed valid run ID', changedRun: true },
  { name: 'changed valid next action', changedNext: true },
  { name: 'changed explicit receipt reference', changedReceipt: true },
];

for (const scenario of cases) {
  test('historical wait CLI replay refuses ' + scenario.name,
    { timeout: 15000, concurrency: false }, async t => {
      const f = fixture(t, scenario);
      const before = capture(f);
      assert.equal(before.receipts.length, 4);
      for (const known of before.receipts) {
        assert.equal(known.value?.requestId, known.requestId);
        assert.match(known.value?.digest ?? '', /^[a-f0-9]{64}$/);
        assert.equal(known.value?.result?.requestId, known.requestId);
      }
      const runId = scenario.changedRun ? OTHER_RUN_ID : RUN_ID;
      const nextAction = scenario.changedNext ? OTHER_NEXT_ACTION : NEXT_ACTION;
      const changedFlags = [
        ...(scenario.flags ?? []),
        ...(scenario.changedReceipt ? ['--receipt', OTHER_RECEIPT_REF] : []),
      ];
      // Same target, actor and request ID; omit all explicit fences. The
      // original wait evidence binds the historical input and original fences.
      const cli = await runCLI([
        'task', 'wait', f.taskId, '--project', f.root,
        '--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name,
        '--request-id', f.requestId, '--run', runId, '--next', nextAction,
        ...changedFlags,
      ], { cwd: f.root, env: {} });
      const after = capture(f);
      let value = null, parseError;
      try { value = JSON.parse(cli.output); } catch (error) { parseError = error; }
      t.diagnostic(JSON.stringify({
        scenario: scenario.name, runId, nextAction, changedFlags,
        submittedReleasePresent: Object.hasOwn(f.originalInput, 'release'),
        submittedRelease: f.originalInput.release ?? null,
        submittedInspectionPresent: Object.hasOwn(f.originalInput, 'inspection'),
        originalRun: f.originalInput.run,
        originalExpectedRevision: f.originalContext.expectedRevision,
        originalAssignmentId: f.originalContext.assignmentId,
        originalAssignmentGeneration: f.originalContext.assignmentGeneration,
        originalEventSeq: f.receipt.result.eventSeq,
        originalTaskRevision: f.receipt.result.revision,
        currentTaskRevision: after.task?.revision ?? null,
        currentAssignmentId: after.task?.assignment?.id ?? null,
        currentAssignmentGeneration: after.task?.assignmentGeneration ?? null,
        currentRunState: after.task?.run?.state ?? null,
        currentInspectionIsNull: after.task?.run?.inspection === null,
        knownReceipts: after.receipts.length, cliExitCode: cli.exitCode,
        cliOk: value?.ok ?? null, cliResultCode: value?.error?.code ?? null,
        cliReplayed: value?.replayed ?? null, cliEventSeq: value?.eventSeq ?? null,
        cliParseError: parseError?.message ?? null,
        ...(parseError ? { cliOutput: cli.output } : {}),
      }));

      // Verify the full current card, all events and all four complete short receipts
      // before asserting the expected conflict response.
      assert.deepEqual(after.task, before.task, 'The full current task must remain unchanged.');
      assert.deepEqual(after.events, before.events, 'A conflicting replay must not create an event.');
      assert.deepEqual(after.receipts, before.receipts,
        'Preserve every known durable short receipt and its original result.');
      assert.ifError(parseError);
      assert.notEqual(cli.exitCode, 0, cli.output);
      assert.equal(value.ok, false, cli.output);
      assert.equal(value.error?.code, 'REQUEST_ID_CONFLICT', cli.output);
    });
}
