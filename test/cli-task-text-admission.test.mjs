import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-cli-task-text-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const profile = initializeProject(root, { id: 'cli-task-text' });
  const actor = { sessionUuid: randomUUID(), name: 'Writer' };
  const store = openStore({ ...taskStoreOptions(profile), initialize: true });
  let id, question, initial;
  try {
    const created = store.createTask({ title: 'Receive an answer', acceptance: 'Read the question' },
      { actor, requestId: randomUUID() });
    assert.equal(created.target.kind, 'task');
    id = created.target.id;
    const task = store.getTask(id);
    store.claimTask(id, {}, { actor, requestId: randomUUID(), expectedRevision: task.revision,
      assignmentId: null, assignmentGeneration: task.assignmentGeneration });
    const held = store.getTask(id);
    store.commentTask(id, { kind: 'question', text: 'What changed?' }, { actor, requestId: randomUUID(),
      expectedRevision: held.revision, assignmentId: held.assignment.id,
      assignmentGeneration: held.assignmentGeneration });
    initial = store.getTask(id);
    question = initial.comments.at(-1).id;
    assert.ok(Number.isSafeInteger(initial.assignment.renewalNumber) && initial.assignment.renewalNumber >= 0);
  } finally { store.close(); }
  const db = new DatabaseSync(profile.dbPath);
  try { assert.equal(db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete'); }
  finally { db.close(); }
  let opens = 0;
  const call = async (action, input, key = randomUUID()) => {
    const args = ['task', action, id, ...(action === 'question-resolve' ? [question] : []),
      '--project', root, '--agent-id', actor.sessionUuid, '--agent', actor.name, '--request-id', key];
    for (const [name, value] of Object.entries(input))
      args.push('--' + (name === 'renewalNumber' ? 'renewal-number' : name), String(value));
    const result = await runCLI(args, { cwd: root, env: {},
      openStore(options) { opens++; return openStore(options); } });
    assert.ok(Buffer.byteLength(result.output) <= 2048);
    const reply = JSON.parse(result.output);
    assert.equal(result.exitCode, reply.ok ? 0 : 1);
    return reply;
  };
  const inspect = requestId => {
    const reader = openStore({ ...taskStoreOptions(profile), readOnly: true });
    try {
      return { task: reader.getTask(id), events: reader.events({ taskId: id }).items,
        ...(requestId === undefined ? {} : { receipt: reader.getRequest(requestId) }) };
    } finally { reader.close(); }
  };
  return { profile, id, actor, initial, inspect, call, opens: () => opens };
}

test('missing or empty comment and resolution text cannot open a cold writer', async t => {
  for (const action of ['comment', 'question-resolve']) {
    for (const [kind, textInput] of [['missing', {}], ['empty', { text: '' }]]) {
      await t.test(action + ' with ' + kind + ' --text', async t => {
        const { profile, initial, call, opens } = fixture(t);
        const before = fs.readFileSync(profile.dbPath);
        const reply = await call(action, { revision: initial.revision,
          assignment: initial.assignment.id, generation: initial.assignmentGeneration, ...textInput });
        assert.equal(reply.error?.code, 'ARGUMENT_MISSING');
        assert.equal(reply.error.message, 'Option --text is required.');
        const db = new DatabaseSync(profile.dbPath, { readOnly: true });
        let mode;
        try { mode = db.prepare('PRAGMA journal_mode').get().journal_mode; }
        finally { db.close(); }
        assert.deepEqual({ opens: opens(), mode, unchanged: fs.readFileSync(profile.dbPath).equals(before) },
          { opens: 0, mode: 'delete', unchanged: true });
      });
    }
  }
});

for (const action of ['comment', 'question-resolve', 'renew']) {
  test(action + ' retains correction and exact replay after an empty required text refusal', async t => {
    const f = fixture(t), key = randomUUID();
    const before = f.inspect(key);
    const input = { revision: f.initial.revision, assignment: f.initial.assignment.id,
      generation: f.initial.assignmentGeneration,
      ...(action === 'renew' ? { progress: '  Read the source. ', evidence: '  Observed result. ',
        renewalNumber: f.initial.assignment.renewalNumber } : { text: '  Exact text. ' }) };
    const field = action === 'renew' ? 'progress' : 'text';
    const refused = await f.call(action, { ...input, [field]: '' }, key);
    assert.equal(refused.error?.code, 'ARGUMENT_MISSING', JSON.stringify(refused));
    assert.deepEqual(f.inspect(key), before);
    const result = await f.call(action, input, key);
    assert.equal(result.ok, true, JSON.stringify(result));
    const saved = f.inspect(key);
    const replay = await f.call(action, input, key);
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.replayed, true);
    assert.equal(replay.eventSeq, result.eventSeq);
    assert.deepEqual(f.inspect(key), saved);
  });
}

test('supplied malformed text retains precedence over a missing renewal field', async t => {
  const f = fixture(t), bytes = fs.readFileSync(f.profile.dbPath);
  for (const [input, field] of [
    [{ progress: '', evidence: ' \t ' }, 'evidence'],
    [{ evidence: 'x'.repeat(10001) }, 'evidence'],
    [{ progress: 'Read the source', next: ' \t ' }, 'nextAction'],
  ]) {
    const key = randomUUID(), before = f.inspect(key);
    const reply = await f.call('renew', { renewalNumber: f.initial.assignment.renewalNumber, ...input }, key);
    assert.equal(reply.error?.code, 'INVALID_INPUT', JSON.stringify(reply));
    assert.ok(reply.error.message.includes(field));
    assert.deepEqual(f.inspect(key), before);
  }
  assert.equal(f.opens(), 0);
  assert.ok(fs.readFileSync(f.profile.dbPath).equals(bytes));
});

test('nonempty malformed comment, resolution and renewal text cannot switch a cold journal', async t => {
  const { profile, initial, call, opens } = fixture(t);
  const before = fs.readFileSync(profile.dbPath);
  const blank = ' \u2003\t';
  for (const action of ['comment', 'question-resolve']) {
    const reply = await call(action, { text: blank });
    assert.equal(reply.error?.code, 'INVALID_INPUT');
    assert.match(reply.error.message, action === 'comment' ? /text/ : /resolution/);
  }
  for (const field of ['progress', 'evidence', 'next']) {
    for (const bad of [blank, '\u00e9'.repeat(10001)]) {
      const reply = await call('renew', { progress: 'Read input', evidence: 'Fixture',
        renewalNumber: initial.assignment.renewalNumber, [field]: bad });
      assert.equal(reply.error?.code, 'INVALID_INPUT');
      assert.ok(reply.error.message.includes(field === 'next' ? 'nextAction' : field));
    }
  }
  const db = new DatabaseSync(profile.dbPath, { readOnly: true });
  let mode;
  try { mode = db.prepare('PRAGMA journal_mode').get().journal_mode; }
  finally { db.close(); }
  assert.deepEqual({ opens: opens(), mode, unchanged: fs.readFileSync(profile.dbPath).equals(before) },
    { opens: 0, mode: 'delete', unchanged: true });
});

test('accepted text is never trimmed, counted as UTF-8 units or substituted on replay', async t => {
  const { profile, id, actor, inspect, call } = fixture(t);
  const note = '  First line.\n  Last line. ';
  const answer = '  Answer recorded. ';
  const boundary = '\u00e9'.repeat(10000);
  const key = randomUUID();
  for (const [operation, data] of [['comment', { text: note }], ['question-resolve', { text: answer }]]) {
    const result = await call(operation, data);
    assert.equal(result.ok, true, JSON.stringify(result));
  }
  // Capture each fresh observation once. The replay retains the first complete
  // CLI operand, including its counter; it never refreshes from later state.
  const beforeRenew = inspect();
  const input = { progress: boundary, evidence: boundary, next: boundary,
    revision: beforeRenew.task.revision, assignment: beforeRenew.task.assignment.id,
    generation: beforeRenew.task.assignmentGeneration,
    renewalNumber: beforeRenew.task.assignment.renewalNumber };
  const first = await call('renew', input, key);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.eventSeq, null);
  const afterFirst = inspect(key);
  assert.equal(afterFirst.task.revision, beforeRenew.task.revision);
  assert.equal(afterFirst.task.assignment.renewalNumber, input.renewalNumber + 1);
  assert.equal(afterFirst.task.assignment.progress, boundary);
  assert.equal(afterFirst.task.assignment.evidence, boundary);
  assert.equal(afterFirst.task.nextAction, boundary);
  assert.deepEqual(afterFirst.events, beforeRenew.events);
  const omittedKey = randomUUID();
  const omittedInput = { progress: note, evidence: answer,
    revision: afterFirst.task.revision, assignment: afterFirst.task.assignment.id,
    generation: afterFirst.task.assignmentGeneration,
    renewalNumber: afterFirst.task.assignment.renewalNumber };
  const later = await call('renew', omittedInput, omittedKey);
  assert.equal(later.ok, true, JSON.stringify(later));
  assert.equal(later.eventSeq, null);
  const afterLater = inspect(omittedKey);
  assert.equal(afterLater.task.revision, beforeRenew.task.revision);
  assert.equal(afterLater.task.assignment.renewalNumber, omittedInput.renewalNumber + 1);
  assert.equal(afterLater.task.assignment.progress, note);
  assert.equal(afterLater.task.assignment.evidence, answer);
  assert.equal(afterLater.task.nextAction, boundary);
  assert.deepEqual(afterLater.events, beforeRenew.events);
  const replay = await call('renew', input, key);
  assert.equal(replay.replayed, true);
  assert.equal(replay.eventSeq, first.eventSeq);
  const reader = openStore({ ...taskStoreOptions(profile), readOnly: true });
  try {
    const current = reader.getTask(id);
    assert.equal(current.comments[0].resolution.text, answer);
    assert.equal(current.comments[1].text, note);
    assert.equal(current.nextAction, boundary);
    // Short receipts retain the native digest, not the historical request body.
    // Expected intents use only our saved pre-dispatch operands, never current.
    const assertOriginalReceipt = (requestId, supplied, domainInput, original) => {
      const retained = reader.getRequest(requestId);
      const intent = { projectId: profile.projectId, operation: 'renew', targetId: id,
        actor: { ...actor, role: null }, expectedRevision: supplied.revision,
        assignmentId: supplied.assignment, assignmentGeneration: supplied.generation,
        expectedRenewalNumber: supplied.renewalNumber, input: domainInput };
      const digest = createHash('sha256').update(canonicalJSON(intent)).digest('hex');
      assert.equal(retained.digest, digest);
      assert.equal(retained.result.digest, digest);
      assert.equal(Object.hasOwn(retained, 'request'), false);
      assert.equal(Object.hasOwn(retained.result, 'request'), false);
      assert.deepEqual(retained.result.target, { kind: 'task', id });
      assert.equal(retained.result.operation, 'renew');
      assert.equal(retained.result.requestId, requestId);
      assert.equal(retained.result.actorId, actor.sessionUuid);
      assert.equal(retained.result.projectId, profile.projectId);
      assert.equal(retained.result.revision, supplied.revision);
      assert.equal(retained.result.eventSeq, null);
      assert.equal(retained.result.result.renewalNumber, supplied.renewalNumber + 1);
      assert.deepEqual(retained, original);
    };
    assertOriginalReceipt(key, input,
      { progress: boundary, evidence: boundary, nextAction: boundary }, afterFirst.receipt);
    assertOriginalReceipt(omittedKey, omittedInput,
      { progress: note, evidence: answer }, afterLater.receipt);
    assert.deepEqual(current, afterLater.task);
    const events = reader.events({ taskId: id }).items;
    assert.equal(events.length, 5);
    assert.deepEqual(events, beforeRenew.events);
  } finally { reader.close(); }
});

test('missing or empty renewal text cannot open a writer or switch a cold journal', async t => {
  const { profile, initial, call, opens } = fixture(t);
  const before = fs.readFileSync(profile.dbPath);
  const valid = { progress: 'Read input', evidence: 'Fixture',
    revision: initial.revision, assignment: initial.assignment.id,
    generation: initial.assignmentGeneration, renewalNumber: initial.assignment.renewalNumber };
  for (const [field, supplied] of [
    ['progress', false], ['progress', true],
    ['evidence', false], ['evidence', true], ['next', true],
  ]) {
    const input = { ...valid };
    if (supplied) input[field] = '';
    else delete input[field];
    const reply = await call('renew', input);
    assert.equal(reply.error?.code, 'ARGUMENT_MISSING');
    assert.ok(reply.error.message.includes('--' + field));
    assert.equal(opens(), 0, field + ' presence must be checked before opening Store');
  }
  const db = new DatabaseSync(profile.dbPath, { readOnly: true });
  let mode;
  try { mode = db.prepare('PRAGMA journal_mode').get().journal_mode; }
  finally { db.close(); }
  assert.deepEqual({ opens: opens(), mode, unchanged: fs.readFileSync(profile.dbPath).equals(before) },
    { opens: 0, mode: 'delete', unchanged: true });
});
