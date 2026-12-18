import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';

const invalidFences = [
  ['revision syntax', { revision: 'broken' }, '--revision must be an integer.'],
  ['revision range', { revision: '0' }, '--revision is outside its supported range.'],
  ['assignment syntax', { assignment: 'x'.repeat(201) }, 'assignment must be nonblank and contain at most 200 UTF-16 code units.'],
  ['generation syntax', { generation: '-1' }, '--generation must be an integer.'],
  ['generation range', { generation: '9007199254740992' }, '--generation is outside its supported range.'],
];
const commentText = '  A comment retains its original text.\n  Including this whitespace.  ';

function journalMode(profile) {
  const db = new DatabaseSync(profile.dbPath, { readOnly: true });
  try { return db.prepare('PRAGMA journal_mode').get().journal_mode; }
  finally { db.close(); }
}

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-comment-fence-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const profile = initializeProject(root, { id: 'comment-fence-admission' });
  const settings = taskStoreOptions(profile);
  const actor = { sessionUuid: randomUUID(), name: 'Comment fixture holder' };
  const seedRequests = [];
  const seedRequest = () => {
    const id = randomUUID();
    seedRequests.push(id);
    return id;
  };
  const seed = openStore({ ...settings, initialize: true });
  let task;
  try {
    const created = seed.createTask({
      id: 'comment-fence-admission', title: 'Retain the actual comment operation',
      acceptance: 'Reject malformed explicit comment fences before opening a real SQLite writer.',
    }, { actor, requestId: seedRequest() });
    task = seed.getTask(created.target.id);
    seed.claimTask(task.id, {}, {
      actor, requestId: seedRequest(), expectedRevision: task.revision,
      assignmentId: null, assignmentGeneration: task.assignmentGeneration,
    });
    task = seed.getTask(task.id);
    assert.equal(task.assignment.holder.sessionUuid, actor.sessionUuid);
  } finally { seed.close(); }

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
  const call = async (requestId, options = {}) => {
    const fences = options.implicit ? {} : {
      revision: String(task.revision), assignment: task.assignment.id,
      generation: String(task.assignmentGeneration), ...options.fences,
    };
    const result = await runCLI([
      'task', 'comment', ...(options.operands ?? [options.taskId ?? task.id]),
      '--project', root, '--agent-id', options.agentId ?? actor.sessionUuid,
      '--agent', actor.name, '--request-id', requestId,
      '--text', options.text ?? commentText,
      ...Object.entries(fences).flatMap(([key, value]) => ['--' + key, value]),
    ], {
      cwd: root, env: {},
      openStore(options) {
        assert.notEqual(options.readOnly, true, 'This is the ordinary writer boundary.');
        const store = openStore(options);
        calls.opens++;
        const close = store.close.bind(store);
        store.close = (...args) => {
          const value = close(...args);
          calls.closes++;
          return value;
        };
        return store;
      },
    });
    return { result, reply: JSON.parse(result.output) };
  };
  return { profile, task, actor, inspect, call, calls };
}

function coldState(f, requestId) {
  const logical = f.inspect(requestId);
  assert.equal(logical.receipts.at(-1).value, null);
  assert.equal(journalMode(f.profile), 'delete');
  return { logical, bytes: fs.readFileSync(f.profile.dbPath) };
}

function observe(f, requestId, before) {
  const mode = journalMode(f.profile);
  const logical = f.inspect(requestId);
  return {
    ...f.calls, mode,
    bytesEqual: fs.readFileSync(f.profile.dbPath).equals(before.bytes),
    logicalEqual: isDeepStrictEqual(logical, before.logical),
  };
}

for (const [label, fences, message] of invalidFences) {
  test('comment refuses malformed explicit ' + label + ' before writer opening', async t => {
    const f = fixture(t), requestId = '  comment-fence-' + randomUUID() + '  ';
    const before = coldState(f, requestId);
    const { result, reply } = await f.call(requestId, { fences });
    const observed = observe(f, requestId, before);
    t.diagnostic('Comment fence admission ' + JSON.stringify({ input: label, ...observed }));
    assert.equal(result.exitCode, 1, result.output);
    assert.equal(reply.error?.code, 'ARGUMENT_INVALID', result.output);
    assert.equal(reply.error?.message, message, result.output);
    assert.equal(reply.requestId, requestId);
    assert.deepEqual(observed, {
      opens: 0, closes: 0, mode: 'delete', bytesEqual: true, logicalEqual: true,
    });
  });
}

for (const style of ['explicit', 'leading-zero', 'implicit']) {
  test('comment preserves real ' + style + ' fence success', async t => {
    const f = fixture(t), requestId = '  comment-success-' + randomUUID() + '  ';
    const before = coldState(f, requestId);
    const options = style === 'implicit' ? { implicit: true }
      : style === 'leading-zero' ? { fences: {
        revision: '000' + f.task.revision, generation: '000' + f.task.assignmentGeneration,
      } } : {};
    const { result, reply } = await f.call(requestId, options);
    const after = f.inspect(requestId);
    t.diagnostic('Comment fence success ' + JSON.stringify({ style, ...f.calls }));
    assert.equal(result.exitCode, 0, result.output);
    assert.equal(reply.ok, true, result.output);
    assert.equal(reply.requestId, requestId);
    assert.deepEqual(f.calls, { opens: 1, closes: 1 });
    assert.equal(after.task.revision, before.logical.task.revision + 1);
    assert.deepEqual(after.task.assignment, before.logical.task.assignment);
    assert.equal(after.task.comments.length, before.logical.task.comments.length + 1);
    assert.equal(after.task.comments.at(-1).text, commentText);
    assert.equal(after.events.items.length, before.logical.events.items.length + 1);
    assert.deepEqual(after.receipts.slice(0, -1), before.logical.receipts.slice(0, -1));
    const receipt = after.receipts.at(-1).value;
    assert.deepEqual(receipt.result.target, { kind: 'task', id: f.task.id });
    assert.equal(receipt.result.requestId, requestId);
    assert.equal(receipt.result.actorId, f.actor.sessionUuid);
    assert.equal(receipt.result.eventSeq, reply.eventSeq);
  });
}

test('comment preserves the original committed request on an exact fenced replay', async t => {
  const f = fixture(t), requestId = '  comment-replay-' + randomUUID() + '  ';
  coldState(f, requestId);
  const first = await f.call(requestId);
  assert.equal(first.result.exitCode, 0, first.result.output);
  const committed = f.inspect(requestId);
  const second = await f.call(requestId);
  assert.equal(second.result.exitCode, 0, second.result.output);
  assert.equal(second.reply.ok, true, second.result.output);
  assert.equal(second.reply.requestId, requestId);
  assert.equal(second.reply.eventSeq, first.reply.eventSeq);
  assert.deepEqual(f.inspect(requestId), committed);
  assert.deepEqual(f.calls, { opens: 2, closes: 2 });
});

for (const arity of ['missing', 'extra']) {
  for (const malformedFences of [false, true]) {
    const title = malformedFences
      ? 'comment retains ' + arity + '-operand arity precedence over malformed fences'
      : 'comment refuses ' + arity + ' task operand before writer opening';
    test(title, async t => {
      const f = fixture(t), requestId = randomUUID(), before = coldState(f, requestId);
      const sidecars = () => ['-wal', '-shm', '-journal']
        .map(suffix => fs.existsSync(f.profile.dbPath + suffix));
      const beforeSidecars = sidecars();
      assert.deepEqual(beforeSidecars, [false, false, false]);
      const { result, reply } = await f.call(requestId, {
        operands: arity === 'extra' ? [f.task.id, 'extra'] : [],
        ...(malformedFences ? {
          fences: { revision: 'broken', assignment: 'x'.repeat(201), generation: 'broken' },
        } : {}),
      });
      const observed = observe(f, requestId, before), afterSidecars = sidecars();
      t.diagnostic('Comment arity admission ' + JSON.stringify({
        arity, malformedFences, ...observed, beforeSidecars, afterSidecars,
      }));
      assert.equal(result.exitCode, 1, result.output);
      assert.equal(reply.error?.code, 'ARGUMENT_INVALID', result.output);
      assert.equal(reply.error?.message, 'The command requires the task ID.', result.output);
      assert.equal(reply.requestId, requestId);
      assert.deepEqual(observed, {
        opens: 0, closes: 0, mode: 'delete', bytesEqual: true, logicalEqual: true,
      });
      assert.deepEqual(afterSidecars, beforeSidecars);
    });
  }
}

test('comment retains task ID precedence over malformed fences', async t => {
  const f = fixture(t), requestId = randomUUID(), before = coldState(f, requestId);
  const { result, reply } = await f.call(requestId, {
    taskId: '', fences: { revision: 'broken' },
  });
  assert.equal(result.exitCode, 1, result.output);
  assert.equal(reply.error?.code, 'ARGUMENT_INVALID', result.output);
  assert.equal(reply.error?.message, 'task ID must be nonblank and contain at most 200 UTF-16 code units.', result.output);
  assert.equal(reply.requestId, requestId);
  assert.equal(observe(f, requestId, before).logicalEqual, true);
});

test('comment retains actor identity precedence over malformed fences', async t => {
  const f = fixture(t), requestId = randomUUID(), before = coldState(f, requestId);
  const { result, reply } = await f.call(requestId, {
    agentId: 'invalid-actor', fences: { revision: 'broken' },
  });
  assert.equal(result.exitCode, 1, result.output);
  assert.equal(reply.error?.code, 'AGENT_ID_REQUIRED', result.output);
  assert.equal(reply.requestId, requestId);
  assert.deepEqual(observe(f, requestId, before), {
    opens: 0, closes: 0, mode: 'delete', bytesEqual: true, logicalEqual: true,
  });
});

test('comment retains output identity budget precedence over malformed fences', async t => {
  const f = fixture(t);
  const requestId = 'r' + '\u0000'.repeat(199), taskId = 't' + '\u0000'.repeat(199);
  const before = coldState(f, requestId);
  const { result, reply } = await f.call(requestId, {
    taskId, fences: { revision: 'broken', assignment: 'x'.repeat(201), generation: 'broken' },
  });
  assert.equal(result.exitCode, 1, result.output);
  assert.equal(reply.kind, 'task-operation-control-refusal', result.output);
  assert.equal(reply.error?.code, 'OUTPUT_ID_BUDGET_EXCEEDED', result.output);
  assert.equal(reply.requestId, requestId);
  assert.equal(reply.taskId, taskId);
  assert.equal(reply.dispatched, false);
  assert.equal(reply.effect, 'absent');
  assert.deepEqual(observe(f, requestId, before), {
    opens: 0, closes: 0, mode: 'delete', bytesEqual: true, logicalEqual: true,
  });
});

test('comment retains stored-text refusal precedence over malformed fences', async t => {
  const f = fixture(t), requestId = randomUUID(), before = coldState(f, requestId);
  const { result, reply } = await f.call(requestId, {
    text: ' \u2003\t', fences: { revision: 'broken' },
  });
  assert.equal(result.exitCode, 1, result.output);
  assert.equal(reply.error?.code, 'INVALID_INPUT', result.output);
  assert.match(reply.error.message, /text/);
  assert.deepEqual(observe(f, requestId, before), {
    opens: 0, closes: 0, mode: 'delete', bytesEqual: true, logicalEqual: true,
  });
});
