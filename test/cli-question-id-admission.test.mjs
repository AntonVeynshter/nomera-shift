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

const malformedQuestionIds = [
  ['empty', ''],
  ['whitespace only', ' \t\n '],
  ['201 ASCII units', 'q'.repeat(201)],
  ['202 supplementary UTF-16 units', '😀'.repeat(101)],
];
const boundaryQuestionId = 'q' + 'a'.repeat(124) + '._-';

function journalMode(profile) {
  const db = new DatabaseSync(profile.dbPath, { readOnly: true });
  try { return db.prepare('PRAGMA journal_mode').get().journal_mode; }
  finally { db.close(); }
}

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-cli-question-id-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const profile = initializeProject(root, { id: 'cli-question-id' });
  const settings = taskStoreOptions(profile);
  const actor = { sessionUuid: randomUUID(), name: 'Question ID fixture holder' };
  const seedRequests = [];
  const nextSeedRequest = () => {
    const requestId = randomUUID();
    seedRequests.push(requestId);
    return requestId;
  };
  const seed = openStore({ ...settings, initialize: true });
  let task, questionId;
  try {
    const created = seed.createTask({
      id: 'question-id-admission',
      title: 'Receive a question through the ordinary CLI',
      acceptance: 'Retain the question and its original request evidence.',
    }, { actor, requestId: nextSeedRequest() });
    assert.deepEqual(created.target, { kind: 'task', id: 'question-id-admission' });
    task = seed.getTask(created.target.id);
    const claimed = seed.claimTask(task.id, {}, {
      actor, requestId: nextSeedRequest(), expectedRevision: task.revision,
      assignmentId: null, assignmentGeneration: task.assignmentGeneration,
    });
    assert.deepEqual(claimed.target, { kind: 'task', id: task.id });
    task = seed.getTask(task.id);
    const questioned = seed.commentTask(task.id, { kind: 'question', text: 'What should be received?' }, {
      actor, requestId: nextSeedRequest(), expectedRevision: task.revision,
      assignmentId: task.assignment.id, assignmentGeneration: task.assignmentGeneration,
    });
    task = seed.getTask(task.id);
    questionId = task.comments.at(-1).id;
    assert.equal(questionId, questioned.result.commentId);
    assert.equal(task.assignment.holder.sessionUuid, actor.sessionUuid);
    assert.equal(task.comments.at(-1).kind, 'question');
  } finally { seed.close(); }

  // A real writer can switch this cold database to WAL even when a later
  // domain validation refuses the requested question operation.
  const db = new DatabaseSync(profile.dbPath);
  try { assert.equal(db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete'); }
  finally { db.close(); }

  const inspect = requestId => {
    const reader = openStore({ ...settings, readOnly: true });
    try {
      return {
        task: reader.getTask(task.id),
        events: reader.events({ taskId: task.id, limit: 1000 }),
        receipts: [...seedRequests, requestId].map(id => ({ requestId: id, value: reader.getRequest(id) })),
      };
    } finally { reader.close(); }
  };

  const calls = { opens: 0, closes: 0 };
  const call = async (action, suppliedQuestionId, requestId, questionOperands = [suppliedQuestionId]) => {
    // Ordinary cases retain the empty fourth operand; arity controls vary only this tail.
    const positional = ['task', action, task.id, ...questionOperands];
    const result = await runCLI([
      ...positional, '--project', root,
      '--agent-id', actor.sessionUuid, '--agent', actor.name, '--request-id', requestId,
      '--revision', String(task.revision), '--assignment', task.assignment.id,
      '--generation', String(task.assignmentGeneration),
      ...(action === 'question-resolve' ? ['--text', 'The ordinary resolution text is valid.'] : []),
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
  return { profile, questionId, inspect, call, calls };
}

for (const action of ['question-read', 'question-resolve']) {
  for (const [label, questionId] of malformedQuestionIds) {
    test(action + ' rejects a malformed question ID before writer open: ' + label, async t => {
      const f = fixture(t);
      const requestId = '  ' + action + '-question-id-' + randomUUID() + '  ';
      const before = f.inspect(requestId);
      assert.equal(before.receipts.at(-1).value, null);
      assert.equal(journalMode(f.profile), 'delete');
      const beforeBytes = fs.readFileSync(f.profile.dbPath);

      const { result, reply } = await f.call(action, questionId, requestId);
      const mode = journalMode(f.profile);
      const after = f.inspect(requestId);
      const observation = {
        opens: f.calls.opens,
        mode,
        unchanged: fs.readFileSync(f.profile.dbPath).equals(beforeBytes),
      };
      t.diagnostic('Question ID admission ' + JSON.stringify({
        action, input: label, ...observation, closeReturns: f.calls.closes,
      }));

      assert.equal(result.exitCode, 1, result.output);
      assert.equal(reply.ok, false, result.output);
      assert.equal(reply.error?.code, 'ARGUMENT_INVALID', result.output);
      assert.equal(reply.error?.message, 'question ID must be nonblank and contain at most 200 UTF-16 code units.', result.output);
      assert.equal(reply.requestId, requestId, 'The supplied request identity is retained verbatim.');
      assert.deepEqual(after, before, 'Task, events, seed receipts and the new request remain unchanged.');
      assert.deepEqual(observation, { opens: 0, mode: 'delete', unchanged: true });
      assert.equal(f.calls.closes, 0);
    });
  }

  for (const [label, questionId] of [['high surrogate', '\ud800'], ['low surrogate', '\udc00']]) {
    test(action + ' retains its early UTF-16 refusal for a lone ' + label, async t => {
      const f = fixture(t), requestId = randomUUID();
      const before = f.inspect(requestId), beforeBytes = fs.readFileSync(f.profile.dbPath);
      assert.equal(journalMode(f.profile), 'delete');
      const { result, reply } = await f.call(action, questionId, requestId);
      assert.equal(result.exitCode, 1, result.output);
      assert.equal(reply.ok, false, result.output);
      assert.equal(reply.error?.code, 'UTF8_TEXT_INVALID', result.output);
      assert.equal(reply.error?.field, 'input.questionId', result.output);
      assert.equal(reply.dispatched, false);
      assert.equal(reply.effect, 'absent');
      assert.deepEqual(f.calls, { opens: 0, closes: 0 });
      assert.equal(journalMode(f.profile), 'delete');
      assert.ok(fs.readFileSync(f.profile.dbPath).equals(beforeBytes));
      assert.deepEqual(f.inspect(requestId), before, 'Malformed UTF-16 creates no task, event or receipt change.');
    });
  }

  for (const [label, operands] of [['missing', []], ['extra', ['bad/question', 'unexpected']]]) {
    test(action + ' retains its ' + label + ' operand arity refusal', async t => {
      const f = fixture(t), requestId = randomUUID();
      const before = f.inspect(requestId);
      const { result, reply } = await f.call(action, undefined, requestId, operands);
      assert.equal(result.exitCode, 1, result.output);
      assert.equal(reply.error?.code, 'ARGUMENT_INVALID', result.output);
      assert.equal(reply.error?.message, 'The command requires the task ID and question ID.', result.output);
      assert.equal(reply.requestId, requestId);
      assert.deepEqual(f.inspect(requestId), before, 'The arity refusal creates no logical change.');
      assert.deepEqual(f.calls, { opens: 0, closes: 0 });
      assert.equal(journalMode(f.profile), 'delete');
    });
  }

  test(action + ' admits a 128-character punctuated question ID to the real writer', async t => {
    const f = fixture(t);
    const requestId = '  ' + action + '-question-boundary-' + randomUUID() + '  ';
    assert.equal(boundaryQuestionId.length, 128);
    assert.equal(Buffer.byteLength(boundaryQuestionId, 'utf8'), 128);
    assert.notEqual(boundaryQuestionId, f.questionId);
    const before = f.inspect(requestId);
    assert.equal(before.receipts.at(-1).value, null);
    assert.equal(journalMode(f.profile), 'delete');
    const beforeBytes = fs.readFileSync(f.profile.dbPath);

    const { result, reply } = await f.call(action, boundaryQuestionId, requestId);
    const mode = journalMode(f.profile);
    const after = f.inspect(requestId);
    t.diagnostic('Question ID boundary admission ' + JSON.stringify({
      action, opens: f.calls.opens, closeReturns: f.calls.closes, mode,
      unchanged: fs.readFileSync(f.profile.dbPath).equals(beforeBytes),
    }));

    assert.equal(result.exitCode, 1, result.output);
    assert.equal(reply.ok, false, result.output);
    assert.equal(reply.error?.code, 'QUESTION_NOT_FOUND', result.output);
    assert.equal(reply.requestId, requestId, 'The supplied request identity is retained verbatim.');
    assert.deepEqual(f.calls, { opens: 1, closes: 1 });
    assert.deepEqual(after, before, 'A missing valid question creates no task, event or receipt change.');
  });
}
