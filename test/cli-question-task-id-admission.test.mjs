import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';

const malformedTaskIds = [
  ['empty', ''],
  ['whitespace only', ' \t '],
  ['201 ASCII units', 't'.repeat(201)],
  ['202 supplementary UTF-16 units', '😀'.repeat(101)],
];
const admittedTaskIds = [
  ['Unicode, punctuation and surrounding whitespace', '  task-ø / [room]:._- 😀  '],
  ['200 ASCII units', 't'.repeat(200)],
  ['200 supplementary UTF-16 units', '😀'.repeat(100)],
];
const resolution = 'The actual task identity was preserved.';

function journalMode(profile) {
  const db = new DatabaseSync(profile.dbPath, { readOnly: true });
  try { return db.prepare('PRAGMA journal_mode').get().journal_mode; }
  finally { db.close(); }
}

function fixture(t, taskId = 'question-task-id-admission') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-cli-question-task-id-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const profile = initializeProject(root, { id: 'cli-question-task-id' });
  const settings = taskStoreOptions(profile);
  const actor = { sessionUuid: randomUUID(), name: 'Question task ID holder' };
  const questioner = { sessionUuid: randomUUID(), name: 'Question fixture author' };
  const seedRequests = [];
  const seedRequest = () => {
    const key = randomUUID();
    seedRequests.push(key);
    return key;
  };
  const seed = openStore({ ...settings, initialize: true });
  let task, questionId;
  try {
    const created = seed.createTask({
      id: taskId, title: 'Preserve the original task identity',
      acceptance: 'Read or resolve the real question without changing its target identity.',
    }, { actor, requestId: seedRequest() });
    assert.deepEqual(created.target, { kind: 'task', id: taskId });
    task = seed.getTask(taskId);
    const claimed = seed.claimTask(taskId, {}, {
      actor, requestId: seedRequest(), expectedRevision: task.revision,
      assignmentId: null, assignmentGeneration: task.assignmentGeneration,
    });
    assert.deepEqual(claimed.target, { kind: 'task', id: taskId });
    task = seed.getTask(taskId);
    const questioned = seed.commentTask(taskId, { kind: 'question', text: 'Was the task identity retained?' }, {
      actor: questioner, requestId: seedRequest(), expectedRevision: task.revision,
      assignmentId: task.assignment.id, assignmentGeneration: task.assignmentGeneration,
    });
    task = seed.getTask(taskId);
    questionId = task.comments.at(-1).id;
    assert.equal(questionId, questioned.result.commentId);
    assert.equal(task.id, taskId);
    assert.equal(task.assignment.holder.sessionUuid, actor.sessionUuid);
  } finally { seed.close(); }

  const db = new DatabaseSync(profile.dbPath);
  try { assert.equal(db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete'); }
  finally { db.close(); }

  const inspect = requestId => {
    const reader = openStore({ ...settings, readOnly: true });
    try {
      return {
        task: reader.getTask(taskId),
        events: reader.events({ taskId, limit: 1000 }),
        receipts: [...seedRequests, requestId].map(id => ({ requestId: id, value: reader.getRequest(id) })),
      };
    } finally { reader.close(); }
  };
  const calls = { opens: 0, closes: 0 };
  const call = async (action, suppliedTaskId, requestId, questionOperands = [questionId]) => {
    const result = await runCLI([
      'task', action, suppliedTaskId, ...questionOperands,
      '--project', root, '--agent-id', actor.sessionUuid, '--agent', actor.name, '--request-id', requestId,
      '--revision', String(task.revision), '--assignment', task.assignment.id,
      '--generation', String(task.assignmentGeneration),
      ...(action === 'question-resolve' ? ['--text', resolution] : []),
    ], {
      cwd: root, env: {},
      openStore(options) {
        calls.opens++;
        const store = openStore(options);
        const close = store.close.bind(store);
        store.close = (...args) => {
          const value = close(...args);
          calls.closes++;
          return value;
        };
        return store;
      },
    });
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
    return { result, reply: JSON.parse(result.output) };
  };
  return { profile, task, actor, questionId, inspect, call, calls };
}

for (const action of ['question-read', 'question-resolve']) {
  for (const [label, taskId] of malformedTaskIds) {
    test(action + ' rejects malformed task ID before writer open: ' + label, async t => {
      const f = fixture(t), requestId = '  ' + action + '-task-id-' + randomUUID() + '  ';
      const before = f.inspect(requestId);
      assert.equal(before.receipts.at(-1).value, null);
      assert.equal(journalMode(f.profile), 'delete');
      const beforeBytes = fs.readFileSync(f.profile.dbPath);

      // Four positional operands: the question ID and all other fields are valid.
      const { result, reply } = await f.call(action, taskId, requestId);
      const mode = journalMode(f.profile);
      const after = f.inspect(requestId);
      const observed = {
        opens: f.calls.opens, mode,
        unchanged: fs.readFileSync(f.profile.dbPath).equals(beforeBytes),
      };
      t.diagnostic('Question task ID admission ' + JSON.stringify({
        action, input: label, ...observed, closeReturns: f.calls.closes,
      }));
      assert.equal(result.exitCode, 1, result.output);
      assert.equal(reply.ok, false, result.output);
      assert.equal(reply.error?.code, 'ARGUMENT_INVALID', result.output);
      assert.equal(reply.error?.message,
        'task ID must be nonblank and contain at most 200 UTF-16 code units.', result.output);
      assert.equal(reply.requestId, requestId);
      assert.deepEqual(after, before, 'Task, events and all request receipts remain unchanged.');
      assert.deepEqual(observed, { opens: 0, mode: 'delete', unchanged: true });
      assert.equal(f.calls.closes, 0);
    });
  }

  for (const arity of ['missing', 'extra']) {
    test(action + ' preserves the ' + arity + ' question operand arity refusal', async t => {
      const f = fixture(t), requestId = randomUUID(), before = f.inspect(requestId);
      // Extra arity deliberately has a blank task ID: arity must still win.
      const taskId = arity === 'extra' ? ' \t ' : f.task.id;
      const tail = arity === 'extra' ? [f.questionId, 'unexpected'] : [];
      const { result, reply } = await f.call(action, taskId, requestId, tail);
      t.diagnostic('Question task ID arity ' + JSON.stringify({
        action, arity, opens: f.calls.opens, closeReturns: f.calls.closes,
      }));
      assert.equal(result.exitCode, 1, result.output);
      assert.equal(reply.error?.code, 'ARGUMENT_INVALID', result.output);
      assert.equal(reply.error?.message, 'The command requires the task ID and question ID.', result.output);
      assert.equal(reply.requestId, requestId);
      assert.deepEqual(f.inspect(requestId), before, 'Arity refusal creates no logical change.');
      assert.deepEqual(f.calls, { opens: 0, closes: 0 });
      assert.equal(journalMode(f.profile), 'delete');
    });
  }

  for (const [label, taskId] of admittedTaskIds) {
    test(action + ' preserves an admitted raw task ID in a real successful operation: ' + label, async t => {
      const f = fixture(t, taskId), requestId = '  ' + action + '-raw-task-' + randomUUID() + '  ';
      if (label.startsWith('200 ')) assert.equal(taskId.length, 200);
      const before = f.inspect(requestId);
      assert.equal(before.task.id, taskId);
      assert.equal(before.receipts.at(-1).value, null);
      assert.equal(journalMode(f.profile), 'delete');
      const beforeBytes = fs.readFileSync(f.profile.dbPath);
      const beforeQuestion = before.task.comments.find(comment => comment.id === f.questionId);
      assert.equal(beforeQuestion.resolved, false);
      assert.deepEqual(beforeQuestion.readBy, []);

      const { result, reply } = await f.call(action, taskId, requestId);
      const mode = journalMode(f.profile), after = f.inspect(requestId);
      t.diagnostic('Question raw task ID success ' + JSON.stringify({
        action, input: label, units: taskId.length, opens: f.calls.opens,
        closeReturns: f.calls.closes, mode,
        unchanged: fs.readFileSync(f.profile.dbPath).equals(beforeBytes),
      }));
      assert.equal(result.exitCode, 0, result.output);
      assert.equal(reply.ok, true, result.output);
      assert.equal(reply.requestId, requestId);
      assert.deepEqual(f.calls, { opens: 1, closes: 1 });
      assert.equal(after.task.id, taskId, 'The task ID is neither trimmed nor substituted.');
      assert.equal(after.task.revision, before.task.revision + 1);
      assert.deepEqual(after.task.assignment, before.task.assignment);
      assert.equal(after.events.items.length, before.events.items.length + 1);
      assert.deepEqual(after.receipts.slice(0, -1), before.receipts.slice(0, -1));
      const receipt = after.receipts.at(-1).value;
      assert.ok(receipt?.result, 'The successful operation has a real request receipt.');
      assert.deepEqual(receipt.result.target, { kind: 'task', id: taskId });
      assert.equal(receipt.result.requestId, requestId);
      assert.equal(receipt.result.actorId, f.actor.sessionUuid);
      assert.equal(receipt.result.projectId, f.profile.projectId);
      assert.equal(receipt.result.revision, after.task.revision);
      assert.equal(receipt.result.eventSeq, reply.eventSeq);
      const question = after.task.comments.find(comment => comment.id === f.questionId);
      if (action === 'question-read') {
        assert.deepEqual(question.readBy.map(reader => reader.sessionUuid), [f.actor.sessionUuid]);
        assert.equal(question.resolved, false);
      } else {
        assert.equal(question.resolved, true);
        assert.equal(question.resolution.text, resolution);
        assert.equal(question.resolution.by.sessionUuid, f.actor.sessionUuid);
      }
    });
  }
}
