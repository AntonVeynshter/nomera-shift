import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';
import { readTaskReplay } from '../src/role-join.mjs';

// Companion guards for the caller-only omitted-kind replay repair.
// Real SQLite receipts and the real CLI; no Store, context, clock or response mocks.
const A = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Comment conflict actor A' };
const B = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Comment conflict actor B' };
const TEXT = '  Preserve the exact original comment request.  ';
const clone = value => structuredClone(value);

function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'kedr-comment-cli-conflicts-')));
  let store;
  t.after(() => {
    const errors = [];
    try { if (store) store.close(); } catch (error) { errors.push(error); }
    try { fs.rmSync(root, { recursive: true, force: true }); }
    catch (error) { errors.push(error); }
    t.diagnostic(JSON.stringify({ fixtureCleanup: errors.length === 0, rootRemoved: !fs.existsSync(root) }));
    if (errors.length) throw new AggregateError(errors, 'Owned comment conflict cleanup failed.');
  });
  const profile = initializeProject(root, { id: 'kedr-comment-cli-conflicts' });
  const settings = taskStoreOptions(profile);
  const relativeDb = path.relative(root, settings.dbPath);
  assert.ok(path.isAbsolute(settings.dbPath) && relativeDb &&
    !path.isAbsolute(relativeDb) && !relativeDb.split(path.sep).includes('..'));
  store = openStore({ ...settings, initialize: true });
  const create = id => {
    const created = store.createTask({
      id, title: id, acceptance: 'Inspect only this private conflict fixture.',
    }, { actor: A, requestId: randomUUID() });
    assert.equal(created.target.kind, 'task');
    assert.equal(created.target.id, id);
    return store.getTask(created.target.id);
  };
  const task = create('original-comment-task');
  const otherTask = create('other-existing-task');
  const requestId = randomUUID();
  // Retain the actual original operands before dispatch. Short receipts do not
  // retain a request body, and a later task cannot reconstruct these operands.
  const originalInput = { text: TEXT };
  const originalContext = { actor: clone(A), requestId, expectedRevision: task.revision };
  const originalRequest = {
    projectId: task.projectId, operation: 'comment', targetId: task.id,
    actor: { ...originalContext.actor, role: null },
    expectedRevision: originalContext.expectedRevision, assignmentId: null,
    input: clone(originalInput),
  };
  const originalDigest = createHash('sha256').update(canonicalJSON(originalRequest)).digest('hex');
  const original = store.commentTask(task.id, originalInput, originalContext);
  const receipt = clone(store.getRequest(requestId));
  assert.deepEqual(originalRequest.input, { text: TEXT });
  assert.equal(Object.hasOwn(originalRequest.input, 'kind'), false);
  assert.equal(originalRequest.expectedRevision, task.revision);
  assert.equal(receipt.digest, originalDigest);
  assert.deepEqual(receipt.result, original);
  const commented = store.getTask(task.id);
  assert.equal(commented.revision, original.revision);
  assert.equal(commented.comments[0].kind, 'note');
  store.commentTask(task.id, { text: 'A later real Store revision.', kind: 'note' }, {
    actor: A, requestId: randomUUID(), expectedRevision: commented.revision,
  });
  const later = store.getTask(task.id);
  assert.ok(later.revision > original.revision);
  assert.equal(later.comments.length, 2);
  assert.deepEqual(store.getRequest(requestId), receipt);
  // Inspect the same public metadata path used by the CLI. This proves the
  // historical binding; it does not supply fences to the CLI under test.
  const replay = readTaskReplay(store, requestId, task.projectId);
  assert.deepEqual(replay.fingerprint, original);
  assert.equal(replay.context.expectedRevision, originalContext.expectedRevision);
  assert.notEqual(replay.context.expectedRevision, later.revision);
  assert.equal(replay.context.assignmentId, null);
  assert.equal(replay.generationOmitted, true);
  return { root, store, taskId: task.id, otherTaskId: otherTask.id, requestId, receipt, originalRequest };
}

const cases = [
  { name: 'changed text', text: 'A different intended comment.' },
  { name: 'question switch', question: true },
  { name: 'different actor', actor: B },
  { name: 'other existing task', otherTask: true },
];

for (const scenario of cases) {
  test('omitted-kind CLI replay refuses ' + scenario.name,
    { timeout: 15000, concurrency: false }, async t => {
      const f = fixture(t);
      const taskIds = [f.taskId, f.otherTaskId];
      const beforeTasks = taskIds.map(id => clone(f.store.getTask(id)));
      const beforeEvents = clone(f.store.events({ limit: 1000 }).items);
      const actor = scenario.actor ?? A;
      // Omit revision and assignment fences: the actual CLI must recover the
      // historical context from the retained request, not the newer task.
      const cli = await runCLI([
        'task', 'comment', scenario.otherTask ? f.otherTaskId : f.taskId,
        '--project', f.root, '--agent-id', actor.sessionUuid, '--agent', actor.name,
        '--request-id', f.requestId, '--text', scenario.text ?? TEXT,
        ...(scenario.question ? ['--question'] : []),
      ], { cwd: f.root, env: {} });

      assert.deepEqual(taskIds.map(id => f.store.getTask(id)), beforeTasks,
        'The original task and the other existing task must both remain unchanged.');
      assert.deepEqual(f.store.events({ limit: 1000 }).items, beforeEvents,
        'A conflicting replay must not create a domain event.');
      assert.deepEqual(f.store.getRequest(f.requestId), f.receipt,
        'Preserve the full original request and historical result.');
      const value = JSON.parse(cli.output);
      t.diagnostic(JSON.stringify({
        scenario: scenario.name, cliExitCode: cli.exitCode,
        cliResultCode: value.error?.code ?? null,
        originalKindPresent: Object.hasOwn(f.originalRequest.input, 'kind'),
      }));
      assert.notEqual(cli.exitCode, 0, cli.output);
      assert.equal(value.ok, false, cli.output);
      assert.equal(value.error?.code, 'REQUEST_ID_CONFLICT', cli.output);
    });
}
